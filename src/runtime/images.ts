import type { ModelMessage as AiMessage } from 'ai'
import { fail, type ModelImage, type ModelMessage } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'

const mediaTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
export function isImageMediaType(value: unknown): value is string {
  return typeof value === 'string' && mediaTypes.has(value)
}
export const imageTokenEstimate = 4096
export const imageByteLimit = 5 * 1024 * 1024
const MAX_REQUEST_IMAGES = 32
const MAX_REQUEST_IMAGE_BYTES = 48 * 1024 * 1024

/** Only Result attachments are interpreted as images; ordinary message text is never parsed. */
export function resultImages(item: Document, projectId: string | undefined, store: Store): readonly ModelImage[] {
  if (item.kind !== 'result' || item.snipped === true) return []
  let envelope: { artifacts?: unknown } | null
  try { envelope = JSON.parse(item.content as string) as { artifacts?: unknown } | null }
  catch { return [] }
  if (!Array.isArray(envelope?.artifacts)) return []
  return envelope.artifacts.flatMap((id: unknown) => {
    if (typeof id !== 'string') return []
    if (projectId === undefined) fail('DATABASE_CORRUPT', 503, 'Image Result is missing its Project.')
    const artifact = store.getArtifact(projectId, id)
    const mediaType = artifact.media_type as string
    if (!mediaTypes.has(mediaType)) return []
    if (Number(artifact.size_bytes) > imageByteLimit) fail('IMAGE_TOO_LARGE', 413, 'Images must not exceed 5 MiB.')
    return [{ projectId, artifactId: id }]
  })
}

export function imageReference(image: ModelImage): string {
  return `lens-artifact:${image.artifactId}`
}

/** Chat-compatible providers need images in user content, after the complete tool-result group. */
export function imageMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const result: ModelMessage[] = []
  let pending: ModelImage[] = []
  let labels: string[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    result.push({ role: 'user', content: `Images attached to tool results: ${labels.join(', ')}`, images: pending })
    pending = []
    labels = []
  }
  for (const message of messages) {
    if (message.role !== 'tool') flush()
    result.push(message)
    if (message.role === 'tool' && message.images?.length) {
      pending.push(...message.images)
      labels.push(`${message.toolName} (${message.toolCallId})`)
    }
  }
  flush()
  return result
}

/** Keep binary data out of stored Context and attempt diagnostics; load verified bytes only for sending. */
export async function materializeImages(messages: readonly AiMessage[], source: readonly ModelMessage[], artifacts?: ArtifactStore): Promise<AiMessage[]> {
  const references = new Map(source.flatMap(message => (message.images ?? []).map(image => [imageReference(image), image] as const)))
  if (references.size === 0) return [...messages]
  if (references.size > MAX_REQUEST_IMAGES) fail('IMAGE_LIMIT_EXCEEDED', 413, `At most ${MAX_REQUEST_IMAGES} images may be included in a single request.`)
  if (artifacts === undefined) fail('ARTIFACT_STORE_UNAVAILABLE', 503, 'Image input requires an Artifact store.')
  const data = new Map<string, string>()
  let totalBytes = 0
  for (const [reference, image] of references) {
    const artifact = artifacts.store.getArtifact(image.projectId, image.artifactId)
    const mediaType = artifact.media_type
    if (!isImageMediaType(mediaType)) fail('IMAGE_FORMAT_UNSUPPORTED', 422, 'Unsupported image format.')
    const size = Number(artifact.size_bytes)
    if (size > imageByteLimit) fail('IMAGE_TOO_LARGE', 413, 'Images must not exceed 5 MiB.')
    totalBytes += size
    if (totalBytes > MAX_REQUEST_IMAGE_BYTES) fail('IMAGE_LIMIT_EXCEEDED', 413, 'Total image bytes in request exceed 48 MiB.')
    data.set(reference, `data:${mediaType};base64,${(await artifacts.read(artifact)).toString('base64')}`)
  }
  return messages.map(message => message.role !== 'user' || typeof message.content === 'string' ? message : {
    ...message, content: message.content.map(part => part.type !== 'image' || typeof part.image !== 'string' ? part : { ...part, image: data.get(part.image) ?? part.image })
  })
}
