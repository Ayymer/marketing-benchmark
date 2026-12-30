export {
  commsMarTechAdapter,
  DKIM_SELECTORS,
  type DnsResolverDeps,
  extractOfferLinksFromHtml,
  extractStoreLinksFromHtml,
  isActiveDkimTxtRecord,
  resolveTxtWithDohFallback,
} from "./comms-martech.js";
export {
  companyIdentityAdapter,
  type FrRegistryItem,
  isNonCommercialEntity,
  scoreFrRegistryCandidate,
} from "./company-identity.js";
export {
  buildContextFetchOptions,
  CollectorAbortError,
  type CollectorOutput,
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  extractHomepageMessaging,
  extractHtmlTitle,
  type HomepageFetchShared,
  homepageMessagingAdapter,
  isAbortError,
  normalizeCollectorFetchResult,
  resolveBrandEntryUrl,
  resolveContextSafeFetch,
  resolveContextSignal,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";
export {
  countDistinctRunObservations,
  DEFAULT_LAYER1_INNER_CONCURRENCY,
  type ExecuteLayer1RunInput,
  type ExecuteLayer1RunOptions,
  type ExecuteLayer1RunResult,
  executeLayer1Run,
  isRetryableCollectorError,
  LAYER1_ADAPTERS,
  Layer1RunError,
  type MonotonicProgressUpdateResult,
  updateLayer1RunProgressMonotonic,
} from "./layer1-runner.js";
export {
  type ItunesAppItem,
  matchItunesApp,
  mobileAppAdapter,
} from "./mobile-app.js";
export { offersPricingAdapter } from "./offers-pricing.js";
export { paidAdsDsaAdapter } from "./paid-ads-dsa.js";
