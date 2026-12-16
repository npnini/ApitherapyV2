import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { db } from '../firebase';
import { getAuth, onAuthStateChanged, User } from 'firebase/auth';
import { collection, getDocs, doc, updateDoc, addDoc, deleteDoc, getDoc, serverTimestamp } from 'firebase/firestore';
import { Protocol, ProtocolType } from '../types/protocol';
import { StingPoint as AcuPoint } from '../types/apipuncture';
import { Measure } from '../types/measure';
import { Trash2, Edit, Plus, Loader, Save, AlertTriangle, FileCheck2, X, Globe, Search, FileText } from 'lucide-react';
import PageTitle from './common/PageTitle';
import ShuttleSelector, { ShuttleItem } from './shared/ShuttleSelector';
import styles from './ProtocolAdmin.module.css';
import { uploadFile, deleteFile } from '../services/storageService';
import DocumentManagement from './shared/DocumentManagement';
import { T, useT, useTranslationContext } from './T';
import { logAction } from '../services/auditLogService';
import { changedFieldPaths, changedFieldsDetail } from '../utils/changedFields';
import Tooltip from './common/Tooltip';
import { StorageLink } from './shared/StorageComponents';
import { getFieldContent, getPointLabel } from '../utils/storageUtils';

// A type for the form state, where points are an array of strings (IDs)
interface ProtocolFormState extends Omit<Protocol, 'points' | 'measureIds'> {
    points: string[];
    measureIds: string[];
    status: 'active' | 'inactive';
    reference_count: number;
}

const ProtocolAdmin: React.FC = () => {
    const { language: currentLang, getTranslation, registerString } = useTranslationContext();
    const [user, setUser] = useState<User | null>(null);
    const [protocols, setProtocols] = useState<Protocol[]>([]);
    const [allAcuPoints, setAllAcuPoints] = useState<AcuPoint[]>([]);
    const [allMeasures, setAllMeasures] = useState<Measure[]>([]);
    const [isLoading, setIsLoading] = useState<boolean>(true);
    const [isFormLoading, setIsFormLoading] = useState<boolean>(false);
    const [editingProtocol, setEditingProtocol] = useState<Partial<ProtocolFormState> | null>(null);
    const [deletingProtocol, setDeletingProtocol] = useState<Protocol | null>(null);
    const [searchTerm, setSearchTerm] = useState('');
    const [formError, setFormError] = useState<string | null>(null);
    const [isDirty, setIsDirty] = useState(false);
    const [fileToUpload, setFileToUpload] = useState<File | null>(null);
    const [appConfig, setAppConfig] = useState<{ defaultLanguage: string; supportedLanguages: string[] }>({ defaultLanguage: 'en', supportedLanguages: ['en'] });

    // String Registry for callbacks and dynamic content
    const stringsToRegister = useMemo(() => [
        'could_not_fetch_data',
        'protocol_name_required',
        'protocol_description_required',
        'at_least_one_point',
        'protocol_name_exists',
        'failed_to_save_protocol',
        'failed_to_delete_protocol',
        'English',
        'Hebrew',
        'Arabic',
        'Russian',
        'Cancel',
        'Saving...',
        'Deleting...',
        'Confirm Delete',
        'Protocol Name',
        'Protocol Description',
        'Protocol Rationale',
        'Protocol',
        'Protocol name is required',
        'Protocol description is required',
        'At least one point is required',
        'Protocol name already exists',
        'Failed to save protocol',
        'Failed to delete protocol',
        'Default language',
        'Enter protocol name',
        'Describe protocol purpose',
        'Explain rationale',
        'Are you sure you want to delete the protocol',
        'Delete Protocol',
        'Edit Protocol',
        'Search protocols...',
        'Available points',
        'Selected points',
        'Available measures',
        'Selected measures',
        'Protocol Type',
        'Standard',
        'Sensitivity',
        'Ad-hoc',
        'sensitivity_protocol_exists',
        'adhoc_protocol_exists'
    ], []);

    useEffect(() => {
        stringsToRegister.forEach(s => registerString(s));
        appConfig.supportedLanguages.forEach(lang => registerString(lang));
    }, [registerString, stringsToRegister, appConfig.supportedLanguages]);

    useEffect(() => {
        const auth = getAuth();
        const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
            setUser(currentUser);
            if (!currentUser) setIsLoading(false);
        });

        const fetchConfig = async () => {
            try {
                const configDoc = await getDoc(doc(db, 'cfg_app_config', 'main'));
                if (configDoc.exists()) {
                    const data = configDoc.data();
                    setAppConfig({
                        defaultLanguage: data.languageSettings?.defaultLanguage || 'en',
                        supportedLanguages: data.languageSettings?.supportedLanguages || ['en']
                    });
                }
            } catch (err) {
                console.error("Error fetching app config:", err);
            }
        };
        fetchConfig();

        return () => unsubscribe();
    }, []);

    const fetchProtocolsAndPoints = useCallback(async () => {
        if (!user) {
            setIsLoading(false);
            setProtocols([]);
            setAllAcuPoints([]);
            setAllMeasures([]);
            return;
        }

        setIsLoading(true);
        try {
            const [protocolSnapshot, pointsSnapshot, measuresSnapshot] = await Promise.all([
                getDocs(collection(db, 'cfg_protocols')),
                getDocs(collection(db, 'cfg_acupuncture_points')),
                getDocs(collection(db, 'cfg_measures'))
            ]);

            const protocolsList = protocolSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }) as Protocol).sort((a, b) => {
                const nameA = (typeof a.name === 'object' ? a.name[appConfig.defaultLanguage] || Object.values(a.name)[0] || '' : a.name).toLowerCase();
                const nameB = (typeof b.name === 'object' ? b.name[appConfig.defaultLanguage] || Object.values(b.name)[0] || '' : b.name).toLowerCase();
                return nameA.localeCompare(nameB);
            });
            setProtocols(protocolsList);

            const pointsList = pointsSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as AcuPoint)).sort((a, b) => a.code.localeCompare(b.code));
            setAllAcuPoints(pointsList);

            const measuresList = measuresSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as Measure)).sort((a, b) => {
                const nameA = (a.name[currentLang] || Object.values(a.name)[0] || '').toLowerCase();
                const nameB = (b.name[currentLang] || Object.values(b.name)[0] || '').toLowerCase();
                return nameA.localeCompare(nameB);
            });
            setAllMeasures(measuresList);

        } catch (error) {
            console.error("Error fetching data:", error);
            setFormError(getTranslation('Could not fetch protocols and points'));
        }
        setIsLoading(false);
    }, [user, getTranslation, appConfig.defaultLanguage]);

    const filteredProtocols = useMemo(() => {
        if (!searchTerm.trim()) return protocols;

        const term = searchTerm.toLowerCase().trim();
        return protocols.filter(protocol => {
            // Search in name
            const name = typeof protocol.name === 'object'
                ? (protocol.name[currentLang] || protocol.name[appConfig.defaultLanguage] || Object.values(protocol.name)[0] || '')
                : (protocol.name as string);
            if (name.toLowerCase().includes(term)) return true;

            // Search in description
            const description = typeof protocol.description === 'object'
                ? (protocol.description[currentLang] || protocol.description[appConfig.defaultLanguage] || Object.values(protocol.description)[0] || '')
                : (protocol.description as string);
            if (description.toLowerCase().includes(term)) return true;

            // Search in rationale
            const rationale = typeof protocol.rationale === 'object'
                ? (protocol.rationale[currentLang] || protocol.rationale[appConfig.defaultLanguage] || Object.values(protocol.rationale)[0] || '')
                : (protocol.rationale as string);
            if (rationale && rationale.toLowerCase().includes(term)) return true;

            return false;
        });
    }, [protocols, searchTerm, currentLang, appConfig.defaultLanguage]);

    useEffect(() => {
        fetchProtocolsAndPoints();
    }, [fetchProtocolsAndPoints]);

    const validateProtocolForm = (protocol: Partial<ProtocolFormState>): boolean => {
        const nameValues = Object.values(protocol.name || {}).map(v => v.trim()).filter(Boolean);
        if (nameValues.length === 0) {
            setFormError(getTranslation('Protocol name is required'));
            return false;
        }

        const descriptionValues = Object.values(protocol.description || {}).map(v => v.trim()).filter(Boolean);
        if (descriptionValues.length === 0) {
            setFormError(getTranslation('Protocol description is required'));
            return false;
        }

        if (!protocol.points || protocol.points.length === 0) {
            setFormError(getTranslation('At least one point is required'));
            return false;
        }

        if (protocol.type === 'sensitivity') {
            const existingSensitivity = protocols.find(p => p.type === 'sensitivity' && p.id !== protocol.id && p.status === 'active');
            if (existingSensitivity) {
                setFormError(getTranslation('Only one active Sensitivity protocol is allowed.'));
                return false;
            }
        }

        if (protocol.type === 'ad-hoc') {
            const existingAdhoc = protocols.find(p => p.type === 'ad-hoc' && p.id !== protocol.id && p.status === 'active');
            if (existingAdhoc) {
                setFormError(getTranslation('Only one active Ad-hoc protocol is allowed.'));
                return false;
            }
        }

        const isNewProtocol = !protocol.id;
        if (isNewProtocol) {
            const currentName = typeof protocol.name === 'object' ? (protocol.name[appConfig.defaultLanguage] || Object.values(protocol.name)[0] || '').trim().toLowerCase() : '';
            if (currentName) {
                const nameExists = protocols.some(p => {
                    const pName = typeof p.name === 'object' ? (p.name[appConfig.defaultLanguage] || Object.values(p.name)[0] || '').trim().toLowerCase() : (p.name as string).toLowerCase();
                    return pName === currentName && p.id !== protocol.id;
                });
                if (nameExists) {
                    setFormError(getTranslation('Protocol name already exists'));
                    return false;
                }
            }
        }

        setFormError(null);
        return true;
    }

    const handleFileUpdate = async (protocol: Partial<ProtocolFormState>, file?: File | null, lang: string = currentLang) => {
        setEditingProtocol(protocol);
        setIsDirty(true);

        if (file) {
            setIsFormLoading(true);
            try {
                const folderName = protocol.id || 'new';
                const firebasePath = `Protocols/${folderName}`;
                const newUrl = await uploadFile(file, firebasePath);

                const currentDocUrls = typeof protocol.documentUrl === 'object' ? { ...protocol.documentUrl } : {};
                const newDocUrls = { ...currentDocUrls, [lang]: newUrl };

                setEditingProtocol({ ...protocol, documentUrl: newDocUrls });
                setFormError(null);
            } catch (err) {
                console.error("Error uploading protocol file:", err);
                setFormError(getTranslation('Failed to upload file.'));
            } finally {
                setIsFormLoading(false);
            }
        }
    };

    const handleSave = async () => {
        if (!editingProtocol) return;

        if (!validateProtocolForm(editingProtocol)) {
            return;
        }

        setIsFormLoading(true);

        try {
            const documentUrl = typeof editingProtocol.documentUrl === 'object' ? editingProtocol.documentUrl : {};

            const protocolToSave: any = {
                name: typeof editingProtocol.name === 'object' ? editingProtocol.name : { [appConfig.defaultLanguage]: editingProtocol.name },
                description: typeof editingProtocol.description === 'object' ? editingProtocol.description : { [appConfig.defaultLanguage]: editingProtocol.description },
                rationale: typeof editingProtocol.rationale === 'object' ? editingProtocol.rationale : { [appConfig.defaultLanguage]: editingProtocol.rationale },
                points: editingProtocol.points!,
                measureIds: editingProtocol.measureIds || [],
                // Measures whose value may be left empty in a treatment (only ones still selected)
                optionalMeasureIds: (editingProtocol.optionalMeasureIds || []).filter(id => (editingProtocol.measureIds || []).includes(id)),
                type: editingProtocol.type || 'standard',
                documentUrl: documentUrl && Object.keys(documentUrl).length > 0 ? documentUrl : null,
                status: editingProtocol.status || 'active',
                reference_count: editingProtocol.reference_count || 0,
                updatedAt: serverTimestamp(),
            };

            const originalPoints = protocols.find((p: Protocol) => p.id === editingProtocol.id)?.points || [];
            const newPoints = editingProtocol.points || [];

            const addedPoints = newPoints.filter((p: string) => !originalPoints.includes(p));
            const removedPoints = originalPoints.filter((p: string) => !newPoints.includes(p));

            const isUpdate = !!editingProtocol.id;
            if (isUpdate) {
                const protocolRef = doc(db, 'cfg_protocols', editingProtocol.id!);
                await updateDoc(protocolRef, protocolToSave);
            } else {
                await addDoc(collection(db, 'cfg_protocols'), { ...protocolToSave, createdAt: serverTimestamp() });
            }

            if (user) {
                const nameObj = protocolToSave.name || editingProtocol.name;
                const protocolDisplayName = typeof nameObj === 'object'
                    ? (nameObj[currentLang] || Object.values(nameObj).find(v => v) || '')
                    : String(nameObj || '');
                logAction(user, {
                    category: 'config',
                    action: isUpdate ? 'update' : 'create',
                    entityType: 'protocol',
                    entityId: editingProtocol.id || '',
                    entityName: protocolDisplayName,
                    // Which fields changed (names only), compared with the protocol as loaded
                    detail: isUpdate ? changedFieldsDetail(
                        changedFieldPaths(protocols.find((p: Protocol) => p.id === editingProtocol.id) as Record<string, any>, protocolToSave, protocolToSave)) : undefined,
                });
            }

            // Update reference counts for points
            for (const pointId of addedPoints) {
                const pointRef = doc(db, 'cfg_acupuncture_points', pointId);
                const pointDoc = await getDoc(pointRef);
                if (pointDoc.exists()) {
                    await updateDoc(pointRef, { reference_count: (pointDoc.data().reference_count || 0) + 1 });
                }
            }

            for (const pointId of removedPoints) {
                const pointRef = doc(db, 'cfg_acupuncture_points', pointId);
                const pointDoc = await getDoc(pointRef);
                if (pointDoc.exists()) {
                    await updateDoc(pointRef, { reference_count: Math.max(0, (pointDoc.data().reference_count || 0) - 1) });
                }
            }

            setEditingProtocol(null);
            setIsDirty(false);
            fetchProtocolsAndPoints();
        } catch (error) {
            setFormError(getTranslation('Failed to save protocol'));
            console.error("Error saving protocol:", error);
        } finally {
            setIsFormLoading(false);
        }
    };

    const confirmDelete = async () => {
        if (!deletingProtocol) return;

        setIsLoading(true);
        try {
            if (deletingProtocol.documentUrl) {
                if (typeof deletingProtocol.documentUrl === 'object') {
                    for (const url of Object.values(deletingProtocol.documentUrl)) {
                        await deleteFile(url);
                    }
                } else if (typeof deletingProtocol.documentUrl === 'string') { // Legacy
                    await deleteFile(deletingProtocol.documentUrl);
                }
            }
            // Log before delete — after deleteDoc, reactive state may re-render/unmount
            if (user) {
                const nameObj = deletingProtocol.name;
                const protocolDisplayName = typeof nameObj === 'object'
                    ? (nameObj[currentLang] || Object.values(nameObj).find(v => v) || '')
                    : String(nameObj || '');
                logAction(user, {
                    category: 'config',
                    action: 'delete',
                    entityType: 'protocol',
                    entityId: deletingProtocol.id,
                    entityName: protocolDisplayName,
                });
            }

            await deleteDoc(doc(db, 'cfg_protocols', deletingProtocol.id));

            // Decement reference counts for all points
            for (const pointId of (deletingProtocol.points || [])) {
                const pId = typeof pointId === 'string' ? pointId : pointId.id;
                const pointRef = doc(db, 'cfg_acupuncture_points', pId);
                const pointDoc = await getDoc(pointRef);
                if (pointDoc.exists()) {
                    await updateDoc(pointRef, { reference_count: Math.max(0, (pointDoc.data().reference_count || 0) - 1) });
                }
            }

            fetchProtocolsAndPoints();
        } catch (error) {
            console.error("Error deleting protocol:", error);
            setFormError(getTranslation('Failed to delete protocol'));
        } finally {
            setIsLoading(false);
            setDeletingProtocol(null);
        }
    };

    const handleFileDelete = (protocol: Partial<ProtocolFormState>, lang: string) => {
        if (!protocol.documentUrl) return;

        const newDocUrls = { ...(typeof protocol.documentUrl === 'object' ? protocol.documentUrl : { en: protocol.documentUrl }) };
        delete (newDocUrls as Record<string, any>)[lang];

        handleFileUpdate({ ...protocol, documentUrl: newDocUrls });
    };

    const onUpdate = (protocol: Partial<ProtocolFormState>) => {
        setEditingProtocol(protocol);
        setIsDirty(true);
    }

    const handleStartEditing = (proto: Protocol) => {
        const pointIds = (proto.points || []).map((p: AcuPoint | string) => typeof p === 'string' ? p : (p as AcuPoint).id);
        setFormError(null);
        setIsDirty(false);
        setEditingProtocol({
            ...proto,
            points: pointIds,
            measureIds: proto.measureIds || [],
            optionalMeasureIds: proto.optionalMeasureIds || [],
            type: proto.type || 'standard',
            name: typeof proto.name === 'string' ? { [appConfig.defaultLanguage]: proto.name } : proto.name,
            description: typeof proto.description === 'string' ? { [appConfig.defaultLanguage]: proto.description } : proto.description,
            rationale: typeof proto.rationale === 'string' ? { [appConfig.defaultLanguage]: proto.rationale } : proto.rationale,
        });
    };

    const handleStartNew = () => {
        setFormError(null);
        setIsDirty(false);
        setEditingProtocol({
            name: { [appConfig.defaultLanguage]: '' },
            description: { [appConfig.defaultLanguage]: '' },
            rationale: { [appConfig.defaultLanguage]: '' },
            points: [],
            measureIds: [],
            optionalMeasureIds: [],
            type: 'standard',
            status: 'active',
            reference_count: 0
        });
    }

    const onCancel = () => {
        setEditingProtocol(null);
        setFileToUpload(null);
        setIsDirty(false);
    }

    return (
        <div className={styles.container}>
            <div className={styles.header}>
                <PageTitle icon={FileText} titleClassName={styles.title}><T>Protocol Configuration</T></PageTitle>
                <div className={styles.headerActions}>
                    <div className={styles.searchContainer}>
                        <Search size={18} className={styles.searchIcon} />
                        <input
                            type="text"
                            placeholder={getTranslation('Search protocols...')}
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            className={styles.searchInput}
                        />
                        {searchTerm && (
                            <button className={styles.clearSearch} onClick={() => setSearchTerm('')}>
                                <X size={14} />
                            </button>
                        )}
                    </div>
                    <button onClick={handleStartNew} className={styles.addButton}>
                        <Plus size={18} className={styles.addButtonIcon} /><T>Add New Protocol</T>
                    </button>
                </div>
            </div>
            {formError && <p className={styles.errorBox}>{formError}</p>}

            {isLoading ? <div className={styles.loaderContainer}><Loader className={styles.loader} size={40} /></div> : (
                <div className={styles.protocolListContainer}>
                    <table className={styles.table}>
                        <thead className={styles.tableHeader}>
                            <tr>
                                <th scope="col" className={styles.headerCell}><T>Protocol Name</T></th>
                                <th scope="col" className={styles.headerCell}><T>Type</T></th>
                                <th scope="col" className={styles.headerCell}><T>Description</T></th>
                                <th scope="col" className={styles.headerCell}><T>Status</T></th>
                                <th scope="col" className={`${styles.headerCell} ${styles.documentCell}`}><T>Document</T></th>
                                <th scope="col" className={`${styles.headerCell} ${styles.actionsCell}`}>
                                    <T>Actions</T>
                                </th>
                            </tr>
                        </thead>
                        <tbody className={styles.tableBody}>
                            {filteredProtocols.length === 0 ? (
                                <tr><td colSpan={5} className={styles.emptyCell}><T>No protocols found</T></td></tr>
                            ) : filteredProtocols.map(protocol => {
                                return (
                                    <tr key={protocol.id} className={styles.tableRow}>
                                        <td className={`${styles.cell} ${styles.protocolName}`}>
                                            {(typeof protocol.name === 'object' ? (protocol.name[currentLang] || protocol.name[appConfig.defaultLanguage] || Object.values(protocol.name)[0]) : protocol.name) as string}
                                        </td>
                                        <td className={styles.cell}>
                                            <span className={`${styles.typeBadge} ${styles['badge' + (protocol.type || 'standard').charAt(0).toUpperCase() + (protocol.type || 'standard').slice(1)]}`}>
                                                <T>{(protocol.type || 'standard').charAt(0).toUpperCase() + (protocol.type || 'standard').slice(1)}</T>
                                            </span>
                                        </td>
                                        <td className={styles.cell}>
                                            {(typeof protocol.description === 'object' ? (protocol.description[currentLang] || protocol.description[appConfig.defaultLanguage] || Object.values(protocol.description)[0]) : protocol.description) as string}
                                        </td>
                                        <td className={styles.cell}>
                                            <span className={`${styles.statusBadge} ${protocol.status === 'active' ? styles.badgeActive : styles.badgeInactive}`}>
                                                <T>{protocol.status === 'active' ? 'Active' : 'Inactive'}</T>
                                            </span>
                                        </td>
                                        <td className={`${styles.cell} ${styles.documentCell}`}>
                                            <StorageLink 
                                                path={protocol.documentUrl} 
                                                lang={currentLang}
                                                className={styles.documentLink}
                                            >
                                                <FileCheck2 size={18} />
                                            </StorageLink>
                                        </td>
                                        <td className={`${styles.cell} ${styles.actionsCell}`}>
                                            <div className={styles.actionsWrapper}>
                                                <Tooltip text={getTranslation('Edit Protocol')}>
                                                    <button onClick={() => handleStartEditing(protocol)} className={styles.actionButton}><Edit size={18} /></button>
                                                </Tooltip>
                                                {protocol.reference_count > 0 ? (
                                                    <Tooltip text={getTranslation('Cannot delete: protocol is referenced in problems')}>
                                                        <button className={`${styles.actionButton} ${styles.deleteButtonDisabled}`} disabled>
                                                            <Trash2 size={18} />
                                                        </button>
                                                    </Tooltip>
                                                ) : (
                                                    <Tooltip text={getTranslation('Delete Protocol')}>
                                                        <button onClick={() => protocol.id && setDeletingProtocol(protocol)} className={`${styles.actionButton} ${styles.deleteButton}`}>
                                                            <Trash2 size={18} />
                                                        </button>
                                                    </Tooltip>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {editingProtocol && <EditProtocolForm
                protocol={editingProtocol}
                allAcuPoints={allAcuPoints}
                allMeasures={allMeasures}
                onSave={handleSave}
                onCancel={() => setEditingProtocol(null)}
                onUpdate={onUpdate}
                onFileUpdate={handleFileUpdate}
                error={formError}
                isSubmitting={isFormLoading}
                onFileDelete={handleFileDelete}
                isDirty={isDirty}
                currentLang={currentLang}
                appConfig={appConfig}
                getTranslation={getTranslation}
            />}

            {deletingProtocol && <DeleteConfirmationModal
                protocol={deletingProtocol}
                onConfirm={confirmDelete}
                onCancel={() => setDeletingProtocol(null)}
                isSubmitting={isLoading}
            />}
        </div>
    );
};

interface EditProtocolFormProps {
    protocol: Partial<ProtocolFormState>;
    allAcuPoints: AcuPoint[];
    allMeasures: Measure[];
    onSave: () => void;
    onCancel: () => void;
    onUpdate: (protocol: Partial<ProtocolFormState>) => void;
    onFileUpdate: (protocol: Partial<ProtocolFormState>, file: File, lang: string) => void;
    error: string | null;
    isSubmitting: boolean;
    onFileDelete: (protocol: Partial<ProtocolFormState>, lang: string) => void;
    isDirty: boolean;
    currentLang: string;
    appConfig: { defaultLanguage: string; supportedLanguages: string[] };
    getTranslation: (s: string) => string;
}

const TranslationReference: React.FC<{ label: string; text: string | undefined }> = ({ label, text }) => {
    if (!text) return null;
    return (
        <div className={styles.translationReference}>
            <span className={styles.translationReferenceLabel}>{label}</span>
            {text}
        </div>
    );
};

const EditProtocolForm: React.FC<EditProtocolFormProps> = ({ protocol, allAcuPoints, allMeasures, onSave, onCancel, onUpdate, onFileUpdate, error, isSubmitting, onFileDelete, isDirty, currentLang, appConfig, getTranslation }) => {
    const [activeLang, setActiveLang] = useState<string>(currentLang);
    const SUPPORTED_LANGS = appConfig.supportedLanguages;
    const orderedLangs = useMemo(() => [currentLang, ...SUPPORTED_LANGS.filter(l => l !== currentLang).sort()]
        .filter(l => SUPPORTED_LANGS.includes(l)), [currentLang, SUPPORTED_LANGS]);

    const availablePointsForShuttle = useMemo(() => {
        // Build a fresh pool of all possible points
        return allAcuPoints
            .filter(p => p.status === 'active' || (protocol.points || []).includes(p.id))
            .map(p => ({
                id: String(p.id),
                name: `${p.code} - ${getPointLabel(p.label)}`
            }));
    }, [allAcuPoints, protocol.points]);

    const selectedPointsForShuttle = useMemo(() => {
        return (protocol.points || []).map(id => {
            const point = allAcuPoints.find(p => String(p.id) === id);
            return {
                id,
                name: point
                    ? `${point.code} - ${getPointLabel(point.label)}`
                    : id
            };
        });
    }, [allAcuPoints, protocol.points]);

    const availableMeasuresForShuttle = useMemo(() => {
        return allMeasures
            .filter(m => m.status === 'active' || (protocol.measureIds || []).includes(m.id))
            .map(m => ({
                id: String(m.id),
                name: typeof m.name === 'object' ? (m.name[currentLang] || m.name[appConfig.defaultLanguage] || Object.values(m.name)[0] || '') : m.name
            }));
    }, [allMeasures, protocol.measureIds, currentLang, appConfig.defaultLanguage]);

    const selectedMeasuresForShuttle = useMemo(() => {
        return (protocol.measureIds || []).map(id => {
            const measure = allMeasures.find(m => String(m.id) === id);
            return {
                id,
                name: measure
                    ? (typeof measure.name === 'object' ? (measure.name[currentLang] || measure.name[appConfig.defaultLanguage] || Object.values(measure.name)[0] || '') : measure.name)
                    : id
            };
        });
    }, [allMeasures, protocol.measureIds, currentLang, appConfig.defaultLanguage]);

    const handleShuttleChange = (newSelection: ShuttleItem[]) => {
        onUpdate({ ...protocol, points: newSelection.map(item => item.id) });
    };

    const handleMeasureShuttleChange = (newSelection: ShuttleItem[]) => {
        const measureIds = newSelection.map(item => item.id);
        // A newly added measure is required by default; drop removed measures from the optional list
        const optionalMeasureIds = (protocol.optionalMeasureIds || []).filter(id => measureIds.includes(id));
        onUpdate({ ...protocol, measureIds, optionalMeasureIds });
    };

    const handleMeasureRequiredChange = (measureId: string, required: boolean) => {
        const others = (protocol.optionalMeasureIds || []).filter(id => id !== measureId);
        onUpdate({ ...protocol, optionalMeasureIds: required ? others : [...others, measureId] });
    };

    const getLangDisplayName = (lang: string) => {
        switch (lang) {
            case 'he': return getTranslation('Hebrew');
            case 'en': return getTranslation('English');
            case 'ar': return getTranslation('Arabic');
            case 'ru': return getTranslation('Russian');
            default: return lang;
        }
    };

    return (
        <div className={styles.modalOverlay}>
            <div className={styles.modalContent}>
                <div className={styles.formHeader}>
                    <h2 className={styles.formTitle}>{protocol.id ? <T>Edit Protocol</T> : <T>Add New Protocol</T>}</h2>
                    <button onClick={onCancel} className={styles.closeButton}>
                        <X size={24} />
                    </button>
                </div>
                <div className={styles.langTabBar}>
                    {orderedLangs.map(lang => (
                        <button
                            key={lang}
                            type="button"
                            className={`${styles.langTab} ${activeLang === lang ? styles.langTabActive : ''}`}
                            onClick={() => setActiveLang(lang)}
                        >
                            {getLangDisplayName(lang)}
                        </button>
                    ))}
                </div>
                {error && <p className={styles.formError}>{error}</p>}
                <div className={styles.formGrid}>
                    {isSubmitting ? <div className={styles.formLoader}><Loader className={styles.loader} size={32} /></div> : (
                        <>
                            <div className={styles.statusToggleContainer}>
                                <span className={styles.statusLabel}><T>Status</T>:</span>
                                <label className={styles.switch}>
                                    <input
                                        type="checkbox"
                                        checked={protocol.status === 'active'}
                                        onChange={(e) => {
                                            onUpdate({ ...protocol, status: e.target.checked ? 'active' : 'inactive' });
                                        }}
                                    />
                                    <span className={styles.slider}></span>
                                </label>
                                <span className={`${styles.statusText} ${protocol.status === 'active' ? styles.statusActive : styles.statusInactive}`}>
                                    <T>{protocol.status === 'active' ? 'Active' : 'Inactive'}</T>
                                </span>
                            </div>
                            <div>
                                <label className={styles.formLabel}><T>Protocol Type</T></label>
                                <div className={styles.typeSelector}>
                                    <button
                                        type="button"
                                        className={`${styles.typeButton} ${protocol.type === 'standard' || !protocol.type ? styles.typeButtonActive : ''}`}
                                        onClick={() => onUpdate({ ...protocol, type: 'standard' })}
                                    >
                                        <T>Standard</T>
                                    </button>
                                    <button
                                        type="button"
                                        className={`${styles.typeButton} ${protocol.type === 'sensitivity' ? styles.typeButtonActive : ''}`}
                                        onClick={() => onUpdate({ ...protocol, type: 'sensitivity' })}
                                    >
                                        <T>Sensitivity</T>
                                    </button>
                                    <button
                                        type="button"
                                        className={`${styles.typeButton} ${protocol.type === 'ad-hoc' ? styles.typeButtonActive : ''}`}
                                        onClick={() => onUpdate({ ...protocol, type: 'ad-hoc' })}
                                    >
                                        <T>Ad-hoc</T>
                                    </button>
                                </div>
                            </div>
                            <div>
                                <div className={styles.labelWrapper}>
                                    <label htmlFor='protocolName' className={styles.formLabel}>
                                        <T>Protocol Name</T>
                                        <span className={styles.requiredAsterisk}>*</span>
                                    </label>
                                    <div className={styles.indicatorContainer}>
                                        <Globe size={14} className={styles.indicatorIcon} />
                                        <span className={styles.translationCounter}>
                                            {Object.values(protocol.name || {}).filter(Boolean).length}/{SUPPORTED_LANGS.length}
                                        </span>
                                    </div>
                                </div>
                                {activeLang !== appConfig.defaultLanguage && !((protocol.name as Record<string, string>)?.[activeLang]) && (
                                    <TranslationReference
                                        label={`${getTranslation('Default language')}: ${getLangDisplayName(appConfig.defaultLanguage)}`}
                                        text={(protocol.name as Record<string, string>)?.[appConfig.defaultLanguage]}
                                    />
                                )}
                                <input
                                    id='protocolName'
                                    type="text"
                                    placeholder={getTranslation('Enter protocol name')}
                                    value={((protocol.name as Record<string, string>)?.[activeLang] || '') as string}
                                    onChange={(e) => onUpdate({
                                        ...protocol,
                                        name: { ...(protocol.name as Record<string, string> || {}), [activeLang]: e.target.value }
                                    })}
                                    className={styles.formInput}
                                />
                            </div>
                            <div>
                                <div className={styles.labelWrapper}>
                                    <label htmlFor='protocolDescription' className={styles.formLabel}>
                                        <T>Protocol Description</T>
                                        <span className={styles.requiredAsterisk}>*</span>
                                    </label>
                                    <div className={styles.indicatorContainer}>
                                        <Globe size={14} className={styles.indicatorIcon} />
                                        <span className={styles.translationCounter}>
                                            {Object.values(protocol.description || {}).filter(Boolean).length}/{SUPPORTED_LANGS.length}
                                        </span>
                                    </div>
                                </div>
                                {activeLang !== appConfig.defaultLanguage && !((protocol.description as Record<string, string>)?.[activeLang]) && (
                                    <TranslationReference
                                        label={`${getTranslation('Default language')}: ${getLangDisplayName(appConfig.defaultLanguage)}`}
                                        text={(protocol.description as Record<string, string>)?.[appConfig.defaultLanguage]}
                                    />
                                )}
                                <textarea
                                    id='protocolDescription'
                                    placeholder={getTranslation('Describe protocol purpose')}
                                    value={((protocol.description as Record<string, string>)?.[activeLang] || '') as string}
                                    onChange={(e) => onUpdate({
                                        ...protocol,
                                        description: { ...(protocol.description as Record<string, string> || {}), [activeLang]: e.target.value }
                                    })}
                                    className={styles.formTextarea}
                                />
                            </div>
                            <div>
                                <div className={styles.labelWrapper}>
                                    <label htmlFor='protocolRationale' className={styles.formLabel}><T>Protocol Rationale</T></label>
                                    <div className={styles.indicatorContainer}>
                                        <Globe size={14} className={styles.indicatorIcon} />
                                        <span className={styles.translationCounter}>
                                            {Object.values(protocol.rationale || {}).filter(Boolean).length}/{SUPPORTED_LANGS.length}
                                        </span>
                                    </div>
                                </div>
                                {activeLang !== appConfig.defaultLanguage && !((protocol.rationale as Record<string, string>)?.[activeLang]) && (
                                    <TranslationReference
                                        label={`${getTranslation('Default language')}: ${getLangDisplayName(appConfig.defaultLanguage)}`}
                                        text={(protocol.rationale as Record<string, string>)?.[appConfig.defaultLanguage]}
                                    />
                                )}
                                <textarea
                                    id='protocolRationale'
                                    placeholder={getTranslation('Explain rationale')}
                                    value={((protocol.rationale as Record<string, string>)?.[activeLang] || '') as string}
                                    onChange={(e) => onUpdate({
                                        ...protocol,
                                        rationale: { ...(protocol.rationale as Record<string, string> || {}), [activeLang]: e.target.value }
                                    })}
                                    className={styles.formTextarea}
                                />
                            </div>
                            <div>
                                <h3 className={styles.formLabel}>
                                    <T>Select Points</T>
                                    <span className={styles.requiredAsterisk}>*</span>
                                </h3>
                                <div className={styles.shuttleContainer}>
                                    <ShuttleSelector
                                        availableItems={availablePointsForShuttle}
                                        selectedItems={selectedPointsForShuttle}
                                        onSelectionChange={handleShuttleChange}
                                        availableTitle={getTranslation('Available points')}
                                        selectedTitle={getTranslation('Selected points')}
                                        translateNames={false}
                                    />
                                </div>
                            </div>
                            <div>
                                <h3 className={styles.formLabel}>
                                    <T>Select Measures</T>
                                </h3>
                                <div className={styles.shuttleContainer}>
                                    <ShuttleSelector
                                        availableItems={availableMeasuresForShuttle}
                                        selectedItems={selectedMeasuresForShuttle}
                                        onSelectionChange={handleMeasureShuttleChange}
                                        availableTitle={getTranslation('Available measures')}
                                        selectedTitle={getTranslation('Selected measures')}
                                    />
                                </div>
                                {selectedMeasuresForShuttle.length > 0 && (
                                    <div className={styles.requiredMeasures}>
                                        <h4 className={styles.formLabel}><T>Measures that must have a value in the treatment</T></h4>
                                        <p className={styles.requiredMeasuresHint}><T>Clear the box to make a measure optional.</T></p>
                                        {selectedMeasuresForShuttle.map(item => (
                                            <label key={item.id} className={styles.requiredMeasureRow}>
                                                <input
                                                    type="checkbox"
                                                    checked={!(protocol.optionalMeasureIds || []).includes(item.id)}
                                                    onChange={e => handleMeasureRequiredChange(item.id, e.target.checked)}
                                                />
                                                <span>{item.name}</span>
                                            </label>
                                        ))}
                                    </div>
                                )}
                            </div>

                            <DocumentManagement
                                entityName="Protocol"
                                documentUrl={protocol.documentUrl as { [key: string]: string }}
                                onFileChange={(file) => {
                                    if (file) onFileUpdate(protocol, file, activeLang);
                                }}
                                onFileDelete={() => onFileDelete(protocol, activeLang)}
                                isSubmitting={isSubmitting}
                                activeLang={activeLang}
                            />
                        </>
                    )}
                </div>
                <div className={styles.modalActions}>
                    <button onClick={onCancel} className={styles.cancelButton}><T>Cancel</T></button>
                    <button onClick={() => onSave()} disabled={isSubmitting || !isDirty} className={styles.saveButton}>
                        <Save size={16} /> {isSubmitting ? getTranslation('Saving...') : <T>Save Protocol</T>}
                    </button>
                </div>
            </div>
        </div>
    );
}

interface DeleteConfirmationModalProps {
    protocol: Protocol;
    onConfirm: () => void;
    onCancel: () => void;
    isSubmitting: boolean;
}

const DeleteConfirmationModal: React.FC<DeleteConfirmationModalProps> = ({ protocol, onConfirm, onCancel, isSubmitting }) => {
    const { language: currentLang, getTranslation } = useTranslationContext();
    const modalMessage = useT('Are you sure you want to delete the protocol');

    return (
        <div className={styles.modalOverlay}>
            <div className={styles.deleteModalContent}>
                <div className={styles.deleteModalHeader}>
                    <div className={styles.deleteModalIconContainer}>
                        <AlertTriangle className={styles.deleteModalIcon} aria-hidden="true" />
                    </div>
                    <div>
                        <h2 className={styles.deleteModalTitle}><T>Delete Protocol</T></h2>
                        <p className={styles.deleteModalText}>
                            {modalMessage} '{(typeof protocol.name === 'object' ? (protocol.name[currentLang] || Object.values(protocol.name)[0]) : protocol.name) as string}'?
                        </p>
                    </div>
                </div>
                <div className={styles.deleteModalActions}>
                    <button onClick={onCancel} className={styles.deleteCancelButton} disabled={isSubmitting}><T>Cancel</T></button>
                    <button onClick={onConfirm} className={styles.confirmDeleteButton} disabled={isSubmitting}>
                        {isSubmitting ? <T>Deleting...</T> : <T>Confirm Delete</T>}
                    </button>
                </div>
            </div>
        </div>
    )
}

export default ProtocolAdmin;
