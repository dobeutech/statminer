import type { z } from 'zod';
import type {
  ObservationPeriodSchema,
  ObservationSchema,
  ObservationSourceSchema,
  UploadRowSchema,
} from '@/lib/data/observation';

export type Observation = z.infer<typeof ObservationSchema>;
export type ObservationSource = z.infer<typeof ObservationSourceSchema>;
export type ObservationPeriod = z.infer<typeof ObservationPeriodSchema>;
export type UploadRow = z.infer<typeof UploadRowSchema>;
