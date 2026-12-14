import type { CompoundKind } from '../utils/measures/compound';

export type ImprovementDirection = 'UP' | 'DOWN';

/** simple = one number between min and max; compound = a count plus a time unit. */
export type MeasureType = 'simple' | 'compound';

export interface Measure {
    id: string;
    name: { [key: string]: string };
    description: { [key: string]: string };
    /** Missing on measures saved before compound measures existed: read as 'simple'. */
    type?: MeasureType;
    /** Required when type is 'compound'. */
    compoundKind?: CompoundKind;
    /** For a compound measure always 0, 10 and 'DOWN' (the score scale). */
    min: number;
    max: number;
    improvementDirection: ImprovementDirection;
    documentUrl?: string | { [key: string]: string };
    status: 'active' | 'inactive';
    reference_count: number;
}
