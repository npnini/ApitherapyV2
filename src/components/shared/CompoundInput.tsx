import React from 'react';
import styles from './CompoundInput.module.css';
import { CompoundKind, TIME_UNITS, TimeUnit, UNIT_LABELS, isTimeUnit, validateCompound } from '../../utils/measures/compound';
import type { CompoundDraft } from '../../utils/measures/measureInput';

interface CompoundInputProps {
    kind: CompoundKind;
    value: CompoundDraft | undefined;
    onChange: (value: CompoundDraft) => void;
    /** Translates a fixed English string (the app's translation, or the feedback page's own). */
    t: (text: string) => string;
    /** Accessible name of the measure, used for the two inputs' labels. */
    measureName?: string;
    disabled?: boolean;
}

/**
 * Input for a compound measure: a whole-number count plus a time unit.
 *   frequency: [3] [times a day ▾]      duration: [20] [minutes ▾]
 * The unit's limit message is shown as soon as both parts are filled and the count is too high.
 */
const CompoundInput: React.FC<CompoundInputProps> = ({ kind, value, onChange, t, measureName, disabled }) => {
    const draft: CompoundDraft = value ?? { count: '', unit: '' };
    const error = draft.count !== '' && draft.unit !== '' ? validateCompound(kind, draft.count, draft.unit) : '';

    const handleCount = (raw: string) => {
        if (raw === '') {
            onChange({ ...draft, count: '' });
            return;
        }
        const n = Number(raw);
        onChange({ ...draft, count: Number.isFinite(n) ? n : '' });
    };

    const handleUnit = (raw: string) => {
        onChange({ ...draft, unit: isTimeUnit(raw) ? (raw as TimeUnit) : '' });
    };

    const countLabel = t(kind === 'frequency' ? 'Number of times' : 'Length');
    const unitLabel = t('Unit');

    return (
        <div className={styles.wrapper}>
            <div className={styles.row}>
                <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1}
                    className={`${styles.count} ${error ? styles.invalid : ''}`}
                    value={draft.count}
                    onChange={e => handleCount(e.target.value)}
                    aria-label={measureName ? `${measureName}: ${countLabel}` : countLabel}
                    aria-invalid={!!error}
                    disabled={disabled}
                />
                <select
                    className={`${styles.unit} ${error ? styles.invalid : ''}`}
                    value={draft.unit}
                    onChange={e => handleUnit(e.target.value)}
                    aria-label={measureName ? `${measureName}: ${unitLabel}` : unitLabel}
                    disabled={disabled}
                >
                    <option value="" disabled>{unitLabel}</option>
                    {TIME_UNITS.map(u => (
                        <option key={u.unit} value={u.unit}>{t(UNIT_LABELS[kind][u.unit])}</option>
                    ))}
                </select>
            </div>
            {error && <div className={styles.error} role="alert">{t(error)}</div>}
        </div>
    );
};

export default CompoundInput;
