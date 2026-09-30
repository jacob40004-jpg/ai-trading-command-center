// FAIL-CLOSED MODEL ALLOWLIST.
// This is deliberately a code-level constant, not configuration and not an environment variable.
// Changing it requires an explicit code change, a review, and the M2 process in the design doc:
// Standard-tier status re-confirmed on Meta's pricing page, validator tests re-run, and user approval.
import { ErrorCode, fail, ok } from './errors.js';

export const ALLOWED_MODELS = Object.freeze({
  'muse-spark-1.3': Object.freeze({ tier: 'STANDARD', provider: 'Meta', api: 'Meta Model API' }),
});

const WELL_FORMED = /^[a-z0-9][a-z0-9.\-]{0,63}$/;

export function checkModelId(modelId) {
  if (modelId === undefined || modelId === null || modelId === '') {
    return fail(ErrorCode.MODEL_ID_MISSING, 'No model ID is configured. Refusing to fall back to any default model.');
  }
  if (typeof modelId !== 'string') {
    return fail(ErrorCode.MODEL_ID_MALFORMED, 'Model ID must be a string.');
  }
  // Contributor tier permits training on prompts and completions. Blocked before any other check.
  if (modelId.toLowerCase().includes('contributor')) {
    return fail(ErrorCode.MODEL_BLOCKED_CONTRIBUTOR,
      'Contributor-tier model IDs are blocked: their terms permit training on prompts and completions.');
  }
  if (!WELL_FORMED.test(modelId)) {
    return fail(ErrorCode.MODEL_ID_MALFORMED, 'Model ID is malformed (lowercase letters, digits, dots and hyphens only, no whitespace).');
  }
  if (!Object.hasOwn(ALLOWED_MODELS, modelId)) {
    return fail(ErrorCode.MODEL_ID_UNKNOWN, 'Model ID is not on the approved Standard-tier allowlist. No fallback and no automatic newer-model selection.');
  }
  return ok({ modelId, ...ALLOWED_MODELS[modelId] });
}

// Meta documents the response `model` field as the "ID of the model that generated the completion".
// The tier is encoded in that ID, so the ID the API reports is checked too: it must be the configured model
// (or a dated snapshot of it, e.g. "muse-spark-1.3-<suffix>"). Anything else is discarded: no silent fallback,
// no automatic selection of a newer or different model, and never a Contributor-tier model.
export function checkReturnedModel(configuredId, returnedId) {
  if (typeof returnedId !== 'string' || returnedId === '') {
    return fail(ErrorCode.MODEL_MISMATCH, 'The API response did not report which model produced it, so the tier cannot be verified. Output discarded.');
  }
  if (returnedId.toLowerCase().includes('contributor')) {
    return fail(ErrorCode.MODEL_BLOCKED_CONTRIBUTOR, 'The API reported a Contributor-tier model. Output discarded.');
  }
  if (returnedId === configuredId) return ok(returnedId);
  const prefix = `${configuredId}-`;
  if (returnedId.startsWith(prefix) && /^[a-z0-9][a-z0-9.\-]{0,40}$/.test(returnedId.slice(prefix.length))) return ok(returnedId);
  return fail(ErrorCode.MODEL_MISMATCH, 'The API reported a different model than the one configured. Output discarded: no fallback and no automatic model substitution.');
}
