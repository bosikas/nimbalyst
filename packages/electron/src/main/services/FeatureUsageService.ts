import Store from '../utils/privateSettingsStore';
import { featureUsageWrites } from '../utils/deferredSettingsWrites';
import {
  FEATURE_USAGE_KEYS,
  type FeatureUsageRecord,
} from '../../shared/featureUsage';

interface FeatureUsageStore {
  installDate: string;
  features: Record<string, FeatureUsageRecord>;
}

/**
 * Read the install date from the existing FeatureTrackingService store
 * so we preserve the original install date rather than creating a new one.
 */
function resolveInstallDate(): string {
  try {
    const legacyStore = new Store<{ installDate?: string }>({ name: 'feature-tracking' });
    const existing = legacyStore.get('installDate');
    if (existing) return existing;
  } catch {
    // Fall through to default
  }
  return new Date().toISOString();
}

/**
 * Well-known feature keys. Extensible -- any string key works,
 * but these constants provide discoverability and typo prevention.
 */
export const FEATURES = FEATURE_USAGE_KEYS;

/**
 * Tracks feature usage counts with first/last timestamps.
 * Used for local UX decisions (tips, walkthroughs, onboarding nudges).
 * NOT connected to PostHog -- purely local persistence.
 */
export class FeatureUsageService {
  private static instance: FeatureUsageService;
  private readonly file: string;
  private features: FeatureUsageStore['features'];

  private constructor() {
    const store = new Store<FeatureUsageStore>({
      name: 'feature-usage',
      defaults: {
        installDate: resolveInstallDate(),
        features: {},
      },
    });
    this.file = store.path;
    this.features = store.get('features') || {};
  }

  public static getInstance(): FeatureUsageService {
    if (!this.instance) {
      this.instance = new FeatureUsageService();
    }
    return this.instance;
  }

  /**
   * Record a usage event. Increments count, updates lastUsed,
   * sets firstUsed on first occurrence.
   */
  public recordUsage(feature: string): FeatureUsageRecord {
    const now = new Date().toISOString();
    const existing = this.features[feature];

    const record: FeatureUsageRecord = existing
      ? { count: existing.count + 1, firstUsed: existing.firstUsed, lastUsed: now }
      : { count: 1, firstUsed: now, lastUsed: now };

    this.features = { ...this.features, [feature]: record };
    featureUsageWrites.set(this.file, 'features', this.features);
    return { ...record };
  }

  /**
   * Get the usage record for a feature, or undefined if never used.
   */
  public getUsage(feature: string): FeatureUsageRecord | undefined {
    const record = this.features[feature];
    return record && { ...record };
  }

  /**
   * Get the usage count for a feature (0 if never used).
   */
  public getCount(feature: string): number {
    return this.getUsage(feature)?.count ?? 0;
  }

  /**
   * Check if a feature has ever been used.
   */
  public hasBeenUsed(feature: string): boolean {
    return this.getCount(feature) > 0;
  }

  /**
   * Check if usage count has reached a threshold.
   */
  public hasReachedCount(feature: string, threshold: number): boolean {
    return this.getCount(feature) >= threshold;
  }

  /**
   * Get all usage records.
   */
  public getAllUsage(): Record<string, FeatureUsageRecord> {
    return structuredClone(this.features);
  }
}
