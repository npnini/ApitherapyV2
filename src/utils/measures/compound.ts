/**
 * Compound measures: a value entered as a count plus a time unit.
 *
 *   frequency: "how many times per unit"   e.g. 3 times a day
 *   duration:  "how long it lasts"          e.g. 20 minutes
 *
 * The entered count and unit are turned into a single score from 0 to 10 on a logarithmic
 * scale, so the graph, BigQuery and the effectiveness analysis keep treating the measure as an
 * ordinary 0–10 measure where lower is better (min 0, max 10, improvementDirection 'DOWN').
 *
 *   count 0            → 0 (the event no longer happens / no longer lasts)
 *   otherwise          → 1 + 9 × (log10(x) − log10(low)) / (log10(high) − log10(low))
 *     frequency: x = times per second; low = 1 a year, high = 59 a second
 *     duration:  x = seconds;          low = 1 second, high = 1 year
 *
 * Each unit has a maximum count (one less than the number of the next smaller unit that fits
 * in it); a higher count has to be entered with another unit. See
 * docs/Future/Compound-Measures-Plan.md.
 */

export type CompoundKind = 'frequency' | 'duration';
export type TimeUnit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';

export interface CompoundValue {
    count: number;
    unit: TimeUnit;
}

const DAY = 86400;

interface UnitDef {
    unit: TimeUnit;
    seconds: number;
    /** Highest count allowed with this unit, per kind. */
    max: Record<CompoundKind, number>;
}

/** Ordered from the smallest unit to the largest. */
export const TIME_UNITS: UnitDef[] = [
    { unit: 'second', seconds: 1, max: { frequency: 59, duration: 59 } },
    { unit: 'minute', seconds: 60, max: { frequency: 59, duration: 59 } },
    { unit: 'hour', seconds: 3600, max: { frequency: 59, duration: 23 } },
    { unit: 'day', seconds: DAY, max: { frequency: 23, duration: 6 } },
    { unit: 'week', seconds: 7 * DAY, max: { frequency: 6, duration: 4 } },
    { unit: 'month', seconds: 30 * DAY, max: { frequency: 4, duration: 11 } },
    { unit: 'year', seconds: 365 * DAY, max: { frequency: 11, duration: 1 } },
];

const unitDef = (unit: TimeUnit): UnitDef => {
    const def = TIME_UNITS.find(u => u.unit === unit);
    if (!def) throw new Error(`Unknown time unit: ${unit}`);
    return def;
};

export const isTimeUnit = (value: unknown): value is TimeUnit =>
    typeof value === 'string' && TIME_UNITS.some(u => u.unit === value);

/** The scale's anchors: [low → score 1, high → score 10], in times per second or seconds. */
const ANCHORS: Record<CompoundKind, [number, number]> = {
    frequency: [1 / (365 * DAY), 59],
    duration: [1, 365 * DAY],
};

/** Score 0–10 (one decimal) for a valid count and unit. */
export const compoundToScore = (kind: CompoundKind, count: number, unit: TimeUnit): number => {
    if (count <= 0) return 0;
    const seconds = unitDef(unit).seconds;
    const x = kind === 'frequency' ? count / seconds : count * seconds;
    const [low, high] = ANCHORS[kind];
    const score = 1 + 9 * (Math.log10(x) - Math.log10(low)) / (Math.log10(high) - Math.log10(low));
    const clamped = Math.min(10, Math.max(1, score));
    return Math.round(clamped * 10) / 10;
};

export const maxCountFor = (kind: CompoundKind, unit: TimeUnit): number => unitDef(unit).max[kind];

// ── UI strings ───────────────────────────────────────────────────────────────
// Fixed English strings (the app machine-translates per exact string, so every message is a
// complete sentence of its own). The patient feedback page has no machine translation, so the
// Hebrew is given here as well (COMPOUND_STRINGS_HE).

/** Unit labels in the dropdown, short so they fit: frequency "per day", duration "days". */
export const UNIT_LABELS: Record<CompoundKind, Record<TimeUnit, string>> = {
    frequency: {
        second: 'per second',
        minute: 'per minute',
        hour: 'per hour',
        day: 'per day',
        week: 'per week',
        month: 'per month',
        year: 'per year',
    },
    duration: {
        second: 'seconds',
        minute: 'minutes',
        hour: 'hours',
        day: 'days',
        week: 'weeks',
        month: 'months',
        year: 'years',
    },
};

/** Labels when a value is displayed on its own ("3 times a day", "20 minutes"). */
const DISPLAY_LABELS: Record<CompoundKind, Record<TimeUnit, string>> = {
    frequency: {
        second: 'times a second',
        minute: 'times a minute',
        hour: 'times an hour',
        day: 'times a day',
        week: 'times a week',
        month: 'times a month',
        year: 'times a year',
    },
    duration: {
        second: 'seconds',
        minute: 'minutes',
        hour: 'hours',
        day: 'days',
        week: 'weeks',
        month: 'months',
        year: 'years',
    },
};

/** Singular labels for a count of 1 when a value is displayed ("1 time a day", "1 minute"). */
const UNIT_LABELS_ONE: Record<CompoundKind, Record<TimeUnit, string>> = {
    frequency: {
        second: 'time a second',
        minute: 'time a minute',
        hour: 'time an hour',
        day: 'time a day',
        week: 'time a week',
        month: 'time a month',
        year: 'time a year',
    },
    duration: {
        second: 'second',
        minute: 'minute',
        hour: 'hour',
        day: 'day',
        week: 'week',
        month: 'month',
        year: 'year',
    },
};

/** Message shown when the count is above the unit's maximum. */
const LIMIT_MESSAGES: Record<CompoundKind, Record<TimeUnit, string>> = {
    frequency: {
        second: 'Up to 59 times a second.',
        minute: 'Up to 59 times a minute. For more, choose per second.',
        hour: 'Up to 59 times an hour. For more, choose per minute.',
        day: 'Up to 23 times a day. For more, choose per hour.',
        week: 'Up to 6 times a week. For more, choose per day.',
        month: 'Up to 4 times a month. For more, choose per week.',
        year: 'Up to 11 times a year. For more, choose per month.',
    },
    duration: {
        second: 'Up to 59 seconds. For longer, choose minutes.',
        minute: 'Up to 59 minutes. For longer, choose hours.',
        hour: 'Up to 23 hours. For longer, choose days.',
        day: 'Up to 6 days. For longer, choose weeks.',
        week: 'Up to 4 weeks. For longer, choose months.',
        month: 'Up to 11 months. For longer, choose years.',
        year: 'Up to 1 year.',
    },
};

export const MSG_WHOLE_NUMBER = 'Enter a whole number, 0 or more.';
export const MSG_CHOOSE_UNIT = 'Choose a unit.';

/** Error message for an entered count and unit, or '' when the value is valid (English). */
export const validateCompound = (kind: CompoundKind, count: number | '', unit: TimeUnit | ''): string => {
    if (count === '' || !Number.isInteger(count) || count < 0) return MSG_WHOLE_NUMBER;
    if (!unit) return MSG_CHOOSE_UNIT;
    if (count > maxCountFor(kind, unit)) return LIMIT_MESSAGES[kind][unit];
    return '';
};

/** Display text such as "3 times a day" or "20 minutes"; t translates the label. */
export const formatCompound = (
    kind: CompoundKind,
    value: CompoundValue,
    t: (s: string) => string = (s) => s,
): string => {
    const labels = value.count === 1 ? UNIT_LABELS_ONE : DISPLAY_LABELS;
    return `${value.count} ${t(labels[kind][value.unit])}`;
};

/** The compound part of a stored reading, if it has a valid one. */
export const readCompound = (raw: unknown): CompoundValue | null => {
    if (!raw || typeof raw !== 'object') return null;
    const { count, unit } = raw as { count?: unknown; unit?: unknown };
    if (typeof count !== 'number' || !isTimeUnit(unit)) return null;
    return { count, unit };
};

/** Hebrew for the strings above, for the patient feedback page (no machine translation there). */
export const COMPOUND_STRINGS_HE: Record<string, string> = {
    'per second': 'לשנייה',
    'per minute': 'לדקה',
    'per hour': 'לשעה',
    'per day': 'ליום',
    'per week': 'לשבוע',
    'per month': 'לחודש',
    'per year': 'לשנה',
    'times a second': 'פעמים בשנייה',
    'times a minute': 'פעמים בדקה',
    'times an hour': 'פעמים בשעה',
    'times a day': 'פעמים ביום',
    'times a week': 'פעמים בשבוע',
    'times a month': 'פעמים בחודש',
    'times a year': 'פעמים בשנה',
    'seconds': 'שניות',
    'minutes': 'דקות',
    'hours': 'שעות',
    'days': 'ימים',
    'weeks': 'שבועות',
    'months': 'חודשים',
    'years': 'שנים',
    'time a second': 'פעם בשנייה',
    'time a minute': 'פעם בדקה',
    'time an hour': 'פעם בשעה',
    'time a day': 'פעם ביום',
    'time a week': 'פעם בשבוע',
    'time a month': 'פעם בחודש',
    'time a year': 'פעם בשנה',
    'second': 'שנייה',
    'minute': 'דקה',
    'hour': 'שעה',
    'day': 'יום',
    'week': 'שבוע',
    'month': 'חודש',
    'year': 'שנה',
    'Up to 59 times a second.': 'עד 59 פעמים בשנייה.',
    'Up to 59 times a minute. For more, choose per second.': 'עד 59 פעמים בדקה. ליותר, בחרו לשנייה.',
    'Up to 59 times an hour. For more, choose per minute.': 'עד 59 פעמים בשעה. ליותר, בחרו לדקה.',
    'Up to 23 times a day. For more, choose per hour.': 'עד 23 פעמים ביום. ליותר, בחרו לשעה.',
    'Up to 6 times a week. For more, choose per day.': 'עד 6 פעמים בשבוע. ליותר, בחרו ליום.',
    'Up to 4 times a month. For more, choose per week.': 'עד 4 פעמים בחודש. ליותר, בחרו לשבוע.',
    'Up to 11 times a year. For more, choose per month.': 'עד 11 פעמים בשנה. ליותר, בחרו לחודש.',
    'Up to 59 seconds. For longer, choose minutes.': 'עד 59 שניות. לזמן ארוך יותר, בחרו דקות.',
    'Up to 59 minutes. For longer, choose hours.': 'עד 59 דקות. לזמן ארוך יותר, בחרו שעות.',
    'Up to 23 hours. For longer, choose days.': 'עד 23 שעות. לזמן ארוך יותר, בחרו ימים.',
    'Up to 6 days. For longer, choose weeks.': 'עד 6 ימים. לזמן ארוך יותר, בחרו שבועות.',
    'Up to 4 weeks. For longer, choose months.': 'עד 4 שבועות. לזמן ארוך יותר, בחרו חודשים.',
    'Up to 11 months. For longer, choose years.': 'עד 11 חודשים. לזמן ארוך יותר, בחרו שנים.',
    'Up to 1 year.': 'עד שנה אחת.',
    'Enter a whole number, 0 or more.': 'הזינו מספר שלם, 0 או יותר.',
    'Choose a unit.': 'בחרו יחידה.',
    'Number of times': 'מספר פעמים',
    'Length': 'משך',
    'Unit': 'יחידה',
};
