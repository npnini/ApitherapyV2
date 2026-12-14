import { format, startOfDay, startOfWeek, startOfMonth, startOfQuarter, startOfYear } from 'date-fns';
import { MeasuredValueReading } from '../types/patient';
import { Measure } from '../types/measure';

export type DateDensity = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface GroupedReading {
    date: string; // The ID/Key used for X-Axis
    label: string; // The human readable label (e.g. "2025-45 (2025-11-02)")
    displayDate?: string; // Optional secondary label
    timestamp: number;
    notes?: string[]; // Notes collected from readings in this group
    [key: string]: any; // measureId: value
}

/** Key in a GroupedReading that holds a compound measure's entered answer ({count, unit}) */
export const compoundDataKey = (measureId: string): string => `${measureId}__compound`;

export const groupReadingsByDensity = (
    readings: MeasuredValueReading[],
    density: DateDensity,
    validMeasureIds: Set<string> = new Set()
): GroupedReading[] => {
    const groups: Map<string, GroupedReading> = new Map();

    readings.forEach(reading => {
        if (!reading.createdTimestamp) return;
        const date = reading.createdTimestamp.toDate ? reading.createdTimestamp.toDate() : new Date(reading.createdTimestamp);

        let groupDate: Date;
        let mainKey: string;
        let labelText: string;

        switch (density) {
            case 'day':
                groupDate = startOfDay(date);
                mainKey = format(groupDate, 'yyyy-MM-dd');
                labelText = mainKey;
                break;
            case 'week':
                groupDate = startOfWeek(date);
                mainKey = format(groupDate, 'yyyy-II'); // ISO year-week for consistency
                labelText = `${mainKey} (${format(groupDate, 'yyyy-MM-dd')})`;
                break;
            case 'month':
                groupDate = startOfMonth(date);
                mainKey = format(groupDate, 'yyyy-MM');
                labelText = mainKey;
                break;
            case 'quarter':
                groupDate = startOfQuarter(date);
                mainKey = format(groupDate, 'yyyy-Qq');
                labelText = mainKey;
                break;
            case 'year':
                groupDate = startOfYear(date);
                mainKey = format(groupDate, 'yyyy');
                labelText = mainKey;
                break;
            default:
                groupDate = startOfDay(date);
                mainKey = format(groupDate, 'yyyy-MM-dd');
                labelText = mainKey;
        }

        if (!groups.has(mainKey)) {
            groups.set(mainKey, {
                date: mainKey,
                label: labelText,
                timestamp: groupDate.getTime(),
                notes: [],
            });
        }

        const group = groups.get(mainKey)!;
        if (reading.note && reading.note.trim() !== '') {
            if (!group.notes!.includes(reading.note.trim())) {
                group.notes!.push(reading.note.trim());
            }
        }
        reading.readings.forEach(r => {
            // Only include if it's a known measure
            if (validMeasureIds.size > 0 && !validMeasureIds.has(r.measureId)) return;

            // For scale, we take the value. For multiples in same slot, take latest.
            group[r.measureId] = r.value;
            // Compound measures: keep the entered answer (count + unit) next to the score, for the tooltip
            const compoundKey = compoundDataKey(r.measureId);
            if (r.compound) group[compoundKey] = r.compound;
            else delete group[compoundKey];
        });
    });

    return Array.from(groups.values()).sort((a, b) => a.timestamp - b.timestamp);
};

export const getMeasureColor = (index: number): string => {
    const colors = [
        '#3b82f6', // blue-500
        '#ef4444', // red-500
        '#10b981', // emerald-500
        '#f59e0b', // amber-500
        '#8b5cf6', // violet-500
        '#ec4899', // pink-500
        '#06b6d4', // cyan-500
        '#f97316', // orange-500
    ];
    return colors[index % colors.length];
};
