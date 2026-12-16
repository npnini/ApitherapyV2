import React, { useState, useEffect, useCallback } from 'react';
import { collection, getDocs, doc, getDoc, query, where } from 'firebase/firestore';
import { db } from '../../firebase';
import { TreatmentSession } from '../../types/treatmentSession';
import { StingPoint } from '../../types/apipuncture';
import { Protocol } from '../../types/protocol';
import { Measure } from '../../types/measure';
import { formatPointCode } from '../../utils/pointSide';
import { getPointLabel } from '../../utils/storageUtils';
import { T, useT, useTranslationContext } from '../T';
import { CompoundValue, formatCompound, readCompound } from '../../utils/measures/compound';
import { compoundKindOf, isCompoundMeasure } from '../../utils/measures/measureInput';
import { Loader, Calendar, FileText, Activity, Syringe, Info } from 'lucide-react';
import styles from './TreatmentSummary.module.css';

interface TreatmentSummaryProps {
    treatment: TreatmentSession;
    language: string;
    direction: 'ltr' | 'rtl';
}

const getMLValue = (value: any, lang: string): string => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') return value[lang] || value.en || Object.values(value)[0] || '';
    return '';
};

/** A value recorded before the treatment: the number, plus the entered answer for compound measures. */
type PreValue = { value: unknown; compound: CompoundValue | null };

const TreatmentSummary: React.FC<TreatmentSummaryProps> = ({ treatment, language, direction }) => {
    const { registerString, getTranslation } = useTranslationContext();
    const translate = useCallback((text: string) => { registerString(text); return getTranslation(text); }, [registerString, getTranslation]);
    const [protocols, setProtocols] = useState<Protocol[]>([]);
    const [points, setPoints] = useState<StingPoint[]>([]);
    const [measures, setMeasures] = useState<Measure[]>([]);
    const [preValues, setPreValues] = useState<Record<string, PreValue>>({});
    const [isLoading, setIsLoading] = useState(true);

    const tNoProtocols = useT('No protocols used.');
    const tNoPoints = useT('No points stung.');
    const tProtocols = useT('Protocols');
    const tStungPoints = useT('Stung Points');
    const tMeasures = useT('Measures');

    const fetchData = useCallback(async () => {
        setIsLoading(true);
        try {
            // 1. Fetch Basic Config & Data
            const [measuresSnap, protocolsSnap, pointsSnap, readingsSnap] = await Promise.all([
                getDocs(collection(db, 'cfg_measures')),
                getDocs(collection(db, 'cfg_protocols')),
                getDocs(collection(db, 'cfg_acupuncture_points')),
                // Same query as Treatment History (allowed by the rules); filtered to this treatment below
                getDocs(query(collection(db, 'measured_values'), where('patientId', '==', treatment.patientId)))
                    .catch(err => { console.error('TreatmentSummary: failed to load measure values', err); return null; }),
            ]);

            const allProtocols = protocolsSnap.docs.map(d => ({ ...d.data(), id: d.id } as Protocol));

            // 2. Collect all relevant protocol IDs
            const protocolIds = new Set<string>(treatment.protocolIds || []);
            
            // If it was a sensitivity test, ensure the sensitivity protocol is included even if not explicitly in protocolIds
            if (treatment.isSensitivityTest) {
                const sensitivityProto = allProtocols.find(p => p.type === 'sensitivity');
                if (sensitivityProto) protocolIds.add(sensitivityProto.id);
            }

            // 3. Hydrate Protocols
            const usedProtocols = allProtocols.filter(p => protocolIds.has(p.id));
            setProtocols(usedProtocols);

            // 4. Hydrate Points
            const allPoints = pointsSnap.docs.map(d => ({ ...d.data(), id: d.id } as StingPoint));
            const stungPointIds = Object.keys(treatment.stungPoints || {});
            setPoints(allPoints.filter(p => stungPointIds.includes(p.id)));

            // 5. Hydrate Measures based on protocols used in treatment
            const allMeasures = measuresSnap.docs.map(d => ({ ...d.data(), id: d.id } as Measure));
            // Same order as the caretaker's feedback screen: protocol by protocol, each in the
            // order set in its definition; a measure shared by two protocols appears once
            const relevantMeasureIds = new Set<string>();
            usedProtocols.forEach(proto => {
                if (Array.isArray(proto.measureIds)) {
                    proto.measureIds.forEach(mid => relevantMeasureIds.add(mid));
                }
            });
            const measureById = new Map(allMeasures.map(m => [m.id, m]));
            setMeasures(Array.from(relevantMeasureIds)
                .map(mid => measureById.get(mid))
                .filter((m): m is Measure => m !== undefined));

            // 6. Values recorded before this treatment (event 'pre'); the latest wins if there are several
            const toMillis = (ts: any): number => (ts?.toMillis ? ts.toMillis() : ts?.seconds ? ts.seconds * 1000 : 0);
            const preDocs = (readingsSnap?.docs || [])
                .map(d => d.data())
                .filter(d => d.treatmentId === treatment.id && d.event === 'pre')
                .sort((a, b) => toMillis(a.createdTimestamp) - toMillis(b.createdTimestamp));
            const values: Record<string, PreValue> = {};
            preDocs.forEach(d => (d.readings || []).forEach((r: any) => {
                if (r?.measureId) values[r.measureId] = { value: r.value, compound: readCompound(r.compound) };
            }));
            setPreValues(values);

        } catch (err) {
            console.error('TreatmentSummary: failed to load data', err);
        } finally {
            setIsLoading(false);
        }
    }, [treatment]);

    useEffect(() => {
        fetchData();
    }, [fetchData]);

    // Compound measures show the entered answer ("2 times an hour"); no value recorded shows "–"
    const showPreValue = (m: Measure): string => {
        const pre = preValues[m.id];
        if (!pre || pre.value === undefined || pre.value === null || pre.value === '') return '–';
        if (pre.compound && isCompoundMeasure(m)) return formatCompound(compoundKindOf(m), pre.compound, translate);
        return String(pre.value);
    };

    const formatDate = (ts: any) => {
        if (!ts) return '';
        const date = ts.seconds ? new Date(ts.seconds * 1000) : new Date(ts);
        return date.toLocaleString(language, {
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: '2-digit', minute: '2-digit'
        });
    };

    if (isLoading) {
        return (
            <div className={styles.loading}>
                <Loader size={24} className={styles.spinner} />
                <p><T>Loading summary...</T></p>
            </div>
        );
    }

    return (
        <div className={styles.summaryContainer} dir={direction}>
            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><Calendar size={14} /> <T>Date & Time</T></span>
                <span className={styles.infoContent}>{formatDate(treatment.createdTimestamp)}</span>
            </div>

            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><FileText size={14} /> <T>Patient Report</T></span>
                <p className={styles.infoContent}>{treatment.patientReport || <T>No report.</T>}</p>
            </div>

            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><Syringe size={14} /> {tProtocols}</span>
                <div className={styles.protocolsList}>
                    {protocols.length === 0 ? (
                        <p className={styles.emptyText}>{tNoProtocols}</p>
                    ) : protocols.map(p => (
                        <div key={p.id} className={styles.protocolItem}>
                            <Activity size={14} />
                            <span>{getMLValue(p.name, language)}</span>
                        </div>
                    ))}
                </div>
            </div>

            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><Info size={14} /> {tStungPoints}</span>
                <div className={styles.pointsList}>
                    {points.length === 0 ? (
                        <p className={styles.emptyText}>{tNoPoints}</p>
                    ) : points.map(p => (
                        <span key={p.id} className={styles.pointBadge}>
                            <span className={styles.pointCode}>{formatPointCode(p.code, treatment.stungPoints?.[p.id])}</span> {getPointLabel(p.label)}
                        </span>
                    ))}
                </div>
            </div>

            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><Activity size={14} /> {tMeasures} (<T>before treatment</T>)</span>
                <div className={styles.measureNamesList}>
                    {measures.length === 0 ? (
                        <p className={styles.emptyText}><T>No measures recorded.</T></p>
                    ) : (
                        measures.map(m => (
                            <span key={m.id} className={styles.measureNameTag}>
                                {getMLValue(m.name, language)}: <strong>{showPreValue(m)}</strong>
                            </span>
                        ))
                    )}
                </div>
            </div>

            <div className={styles.infoBlock}>
                <span className={styles.infoLabel}><FileText size={14} /> <T>Final Notes</T></span>
                <p className={styles.infoContent}>{treatment.finalNotes || <T>No notes.</T>}</p>
            </div>
        </div>
    );
};

export default TreatmentSummary;
