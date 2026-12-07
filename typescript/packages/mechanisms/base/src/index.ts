/**
 * @module @x402/base - x402 Payment Protocol Base Implementation
 *
 * Re-exports `@x402/evm` and adds Base-specific payment schemes such as `clearing`.
 */

export * from "@x402/evm";

// Clearing scheme
export { ClearingEvmScheme } from "./clearing";
export { CLEARING_SCHEME } from "./clearing/constants";
export type { ClearingDeployment, ClearingPayload } from "./clearing/types";
