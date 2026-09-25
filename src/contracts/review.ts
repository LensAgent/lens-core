import type { Json } from '../core/domain.js'

export interface ReviewContext {
  readonly authorization: readonly Json[]
  readonly workspacePaths: readonly string[]
  readonly evidence: readonly Json[]
}

export type AutoReviewResult = {
  readonly status: 'reviewed'
  readonly risk_level: 'low' | 'medium' | 'high' | 'critical'
  readonly user_authorization: 'unknown' | 'low' | 'medium' | 'high'
  readonly outcome: 'allow' | 'deny'
  readonly rationale: string
} | {
  readonly status: 'failed'
  readonly error_code: string
  readonly rationale: string
}
