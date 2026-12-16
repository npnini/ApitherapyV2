/**
 * Shared handling of what is typed into a measure field, for simple and compound measures,
 * used by every screen that records measure readings.
 */
import type { Measure } from '../../types/measure';
import { CompoundKind, CompoundValue, TimeUnit, compoundToScore, validateCompound } from './compound';

/** A compound value while it is being typed: either part may still be empty. */
export interface CompoundDraft {
    count: number | '';
    unit: TimeUnit | '';
}

/** What a measure field holds: a number (simple) or a draft (compound); '' = nothing typed. */
export type MeasureInputValue = number | '' | CompoundDraft;

/** Minimal measure shape needed here (the patient feedback page has its own measure type). */
export type MeasureLike = Pick<Measure, 'id'> & { type?: string; compoundKind?: CompoundKind | string };

export const isCompoundMeasure = (m: MeasureLike): boolean =>
    m.type === 'compound' && (m.compoundKind === 'frequency' || m.compoundKind === 'duration');

export const compoundKindOf = (m: MeasureLike): CompoundKind =>
    (m.compoundKind === 'duration' ? 'duration' : 'frequency');

const isDraft = (v: MeasureInputValue | undefined): v is CompoundDraft =>
    !!v && typeof v === 'object';

/** True when the field holds a value that can be saved. */
export const isMeasureInputComplete = (m: MeasureLike, v: MeasureInputValue | undefined): boolean => {
    if (isCompoundMeasure(m)) {
        return isDraft(v) && validateCompound(compoundKindOf(m), v.count, v.unit) === '';
    }
    return v !== undefined && v !== '' && !isDraft(v);
};

export interface MeasureReading {
    measureId: string;
    value: number | string;
    compound?: CompoundValue;
}

/** The reading to store, or null when the field isn't complete. */
export const toMeasureReading = (m: MeasureLike, v: MeasureInputValue | undefined): MeasureReading | null => {
    if (!isMeasureInputComplete(m, v)) return null;
    if (isCompoundMeasure(m)) {
        const draft = v as CompoundDraft;
        const compound: CompoundValue = { count: draft.count as number, unit: draft.unit as TimeUnit };
        return { measureId: m.id, value: compoundToScore(compoundKindOf(m), compound.count, compound.unit), compound };
    }
    return { measureId: m.id, value: v as number };
};

/** True when nothing was typed in the field (for a compound measure: neither number nor unit). */
export const isMeasureInputEmpty = (v: MeasureInputValue | undefined): boolean => {
    if (v === undefined || v === '') return true;
    if (isDraft(v)) return v.count === '' && v.unit === '';
    return false;
};

/**
 * True when the field allows saving: a required measure needs a complete value; a measure that is
 * not required may also stay empty (but a half-typed compound value must be completed or cleared).
 */
export const isMeasureInputAcceptable = (m: MeasureLike, v: MeasureInputValue | undefined, required: boolean): boolean =>
    isMeasureInputComplete(m, v) || (!required && isMeasureInputEmpty(v));

/** Minimal protocol shape for deciding which measures are required. */
export interface ProtocolMeasuresLike {
    measureIds?: string[];
    optionalMeasureIds?: string[];
}

/**
 * The measures that must be filled in, for the protocols used in a treatment. A protocol's measure
 * is required unless the protocol lists it in optionalMeasureIds; a measure shared by several
 * protocols is required if any of them requires it.
 */
export const requiredMeasureIdsOf = (protocols: ProtocolMeasuresLike[]): Set<string> => {
    const required = new Set<string>();
    protocols.forEach(p => {
        const optional = new Set(p.optionalMeasureIds || []);
        (p.measureIds || []).forEach(id => { if (!optional.has(id)) required.add(id); });
    });
    return required;
};
