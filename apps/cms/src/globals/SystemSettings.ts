import type { GlobalConfig } from 'payload';
import { isAdmin } from '@/lib/auth/access';
import { validateBoundedInteger } from '@/globals/SiteSettings';

export const SYSTEM_SETTINGS_BOUNDS = {
  workerMemoryLimitMb: { min: 128, max: 8192, default: 512 },
  maxWorkerCountOverride: { min: 0, max: 32, default: 0 },
  healthProbeIntervalMs: { min: 1000, max: 60000, default: 5000 },
} as const;

const bounded =
  (key: keyof typeof SYSTEM_SETTINGS_BOUNDS, label: string) =>
  (value: unknown): true | string =>
    validateBoundedInteger(value, SYSTEM_SETTINGS_BOUNDS[key].min, SYSTEM_SETTINGS_BOUNDS[key].max, label);

/** Read by the Go supervisor with `COALESCE`, so every column stays nullable. */
export const SystemSettings: GlobalConfig = {
  slug: 'system-settings',
  dbName: 'system_settings',
  admin: { group: 'Settings' },
  access: { read: isAdmin, update: isAdmin },
  fields: [
    {
      name: 'workerMemoryLimitMb',
      type: 'number',
      defaultValue: SYSTEM_SETTINGS_BOUNDS.workerMemoryLimitMb.default,
      validate: bounded('workerMemoryLimitMb', 'Worker memory limit'),
    },
    {
      name: 'maxWorkerCountOverride',
      type: 'number',
      defaultValue: SYSTEM_SETTINGS_BOUNDS.maxWorkerCountOverride.default,
      validate: bounded('maxWorkerCountOverride', 'Worker count override'),
    },
    {
      name: 'healthProbeIntervalMs',
      type: 'number',
      defaultValue: SYSTEM_SETTINGS_BOUNDS.healthProbeIntervalMs.default,
      validate: bounded('healthProbeIntervalMs', 'Health probe interval'),
    },
  ],
};
