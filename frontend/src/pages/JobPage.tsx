/* Job page — processing status + finished recipe with editable ingredients
   and clickable timestamps that seek the video. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router'
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  Play,
  Clock,
  Leaf,
} from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ApiError, getJobStatus, getRecipe } from '../lib/api'
import type { JobStage, JobStatus } from '../lib/api'
import { downloadRecipePdf } from '../lib/pdf/recipePdf'
import { patchHistory, getHistory } from '../lib/storage/history'
import type { HistoryRecord } from '../lib/storage/history'

type IngredientEdits = Record<string, { quantity: string; unit: string }>

function editsKey(jobId: string) {
  return `chopframe:ingredient-edits:${jobId}`
}

function readEdits(jobId: string): IngredientEdits {
  if (typeof window === 'undefined' || !jobId) return {}
  try {
    const raw = window.localStorage.getItem(editsKey(jobId))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as IngredientEdits
  } catch {
    return {}
  }
}

function writeEdits(jobId: string, edits: IngredientEdits) {
  if (typeof window === 'undefined' || !jobId) return
  window.localStorage.setItem(editsKey(jobId), JSON.stringify(edits))
}

type UiStage =
  | 'upload'
  | 'transcription'
  | 'video_analysis'
  | 'recipe_generation'
  | 'completed'
  | 'failed'

const STAGES: { key: UiStage; label: string }[] = [
  { key: 'upload', label: 'Uploading' },
  { key: 'transcription', label: 'Transcribing speech' },
  { key: 'video_analysis', label: 'Watching the video' },
  { key: 'recipe_generation', label: 'Writing the recipe' },
  { key: 'completed', label: 'Done' },
]

function stageFor(status: JobStatus, stage: JobStage | null): UiStage {
  if (status === 'failed' || status === 'expired') return 'failed'
  if (status === 'completed') return 'completed'
  if (stage === 'transcription') return 'transcription'
  if (stage === 'video_analysis') return 'video_analysis'
  if (stage === 'recipe_generation') return 'recipe_generation'
  return 'upload'
}

function stageIndex(ui: UiStage): number {
  if (ui === 'failed') return 4
  return STAGES.findIndex((s) => s.key === ui)
}

function labelFor(ui: UiStage): string {
  if (ui === 'failed') return 'Failed'
  if (ui === 'completed') return 'Completed'
  return STAGES.find((s) => s.key === ui)?.label ?? 'Processing'
}

export default function JobPage() {
  const { jobId = '' } = useParams()
  const navigate = useNavigate()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [failedPlayback, setFailedPlayback] = useState<string | null>(null)
  const [editOverrides, setEditOverrides] = useState<
    Record<string, IngredientEdits>
  >({})
  const storedEdits = useMemo(() => (jobId ? readEdits(jobId) : {}), [jobId])
  const edits = editOverrides[jobId] ?? storedEdits

  const historyQuery = useQuery({
    queryKey: ['history', jobId],
    queryFn: () => getHistory(jobId),
    enabled: !!jobId,
  })

  const token = historyQuery.data?.jobAccessToken
  const jobQuery = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => getJobStatus(jobId, token),
    enabled: !!jobId && historyQuery.isSuccess,
    refetchInterval: (query) => {
      const data = query.state.data
      if (query.state.error) return false
      return data?.status === 'processing' || data?.status === 'pending'
        ? 2000
        : false
    },
    retry: (count, error) => {
      if (error instanceof ApiError && error.status && error.status < 500)
        return false
      return count < 2
    },
  })

  const job = jobQuery.data
  const uiStage = job ? stageFor(job.status, job.stage) : 'upload'
  const done = job?.status === 'completed'
  const expired = job?.status === 'expired'
  const failed = job?.status === 'failed' || expired

  const recipeQuery = useQuery({
    queryKey: ['recipe', jobId],
    queryFn: () => getRecipe(jobId, token),
    enabled: !!jobId && done && historyQuery.isSuccess,
    retry: (count, error) =>
      count < 2 &&
      error instanceof ApiError &&
      (!error.status || error.status === 409 || error.status >= 500),
  })

  useEffect(() => {
    if (!jobId || !job) return
    void patchHistory(jobId, {
      status: job.status === 'pending' ? 'processing' : job.status,
      error:
        job.status === 'failed' || job.status === 'expired'
          ? (job.message ?? 'Processing failed.')
          : undefined,
      updatedAt: new Date().toISOString(),
    })
  }, [jobId, job])

  useEffect(() => {
    const recipe = recipeQuery.data
    if (!jobId || !recipe) return
    void patchHistory(jobId, {
      title: recipe.title,
      status: 'completed',
      updatedAt: new Date().toISOString(),
    })
  }, [jobId, recipeQuery.data])

  const errorMessage = useMemo(() => {
    const err = historyQuery.error ?? jobQuery.error ?? recipeQuery.error
    if (!err) return null
    if (err instanceof ApiError) return err.message
    return 'Could not read the job or recipe. Please retry.'
  }, [historyQuery.error, jobQuery.error, recipeQuery.error])

  const history: HistoryRecord | null = historyQuery.data ?? null

  function downloadRecipe() {
    const recipe = recipeQuery.data
    if (!recipe) return
    downloadRecipePdf(recipe, edits)
  }

  function updateEdit(
    index: number,
    field: 'quantity' | 'unit',
    value: string,
  ) {
    const key = String(index)
    const base = editOverrides[jobId] ?? storedEdits
    const ingredient = recipeQuery.data?.ingredients[index]
    const current = base[key] ?? {
      quantity: String(ingredient?.quantity ?? ''),
      unit: ingredient?.unit ?? '',
    }
    const next = { ...base, [key]: { ...current, [field]: value } }
    setEditOverrides((prev) => ({ ...prev, [jobId]: next }))
    writeEdits(jobId, next)
  }

  function seekTo(seconds: number) {
    const video = videoRef.current
    if (!video) return
    video.currentTime = seconds
    void video.play().catch(() => {})
  }

  function formatTime(totalSeconds: number): string {
    const s = Math.max(0, Math.floor(totalSeconds))
    const m = Math.floor(s / 60)
    const r = s % 60
    return `${m}:${String(r).padStart(2, '0')}`
  }

  return (
    <section className="max-w-[720px] w-full space-y-5 px-4 sm:px-6 lg:px-8">
      <div className="space-y-2">
        <p className="text-sm font-semibold text-forest tracking-wide uppercase">
          Job {jobId.slice(0, 8)}
        </p>
        <h1 className="text-2xl md:text-3xl font-bold leading-snug">
          {recipeQuery.data?.title ?? history?.title ?? 'Recipe job'}
        </h1>
      </div>

      {errorMessage && (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>Problem loading job</AlertTitle>
          <AlertDescription>{errorMessage}</AlertDescription>
          <Button
            onClick={() =>
              void (
                historyQuery.error
                  ? historyQuery
                  : jobQuery.error
                  ? jobQuery
                  : recipeQuery
              ).refetch()
            }
          >
            Try again
          </Button>
        </Alert>
      )}

      <Card className="shadow-soft">
        <CardHeader>
          <CardTitle>Status</CardTitle>
          <CardDescription className="text-sm">
            {job?.message ??
              (job
                ? expired
                  ? 'This job has expired.'
                  : labelFor(uiStage)
                : historyQuery.isLoading || jobQuery.isLoading
                ? 'Loading job status…'
                : 'Waiting for status.')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            {STAGES.map((s, i) => {
              const current = stageIndex(uiStage)
              const isDone =
                i < current ||
                (uiStage === 'completed' && i <= 4) ||
                (failed && i < STAGES.findIndex((st) => st.key === job?.stage))
              const isCurrent = !!job && i === current
              return (
                <div
                  key={s.key}
                  className="flex items-center gap-3"
                >
                  <span
                    className={`inline-flex size-9 items-center justify-center radius-pill border-2 border-[var(--color-border)] ${
                      isDone || isCurrent
                        ? 'bg-forest text-white border-forest'
                        : 'bg-surface'
                    }`}
                  >
                    {isDone && !isCurrent ? (
                      <CheckCircle2Icon className="size-4" />
                    ) : isCurrent && !done && !failed ? (
                      <Loader2Icon className="size-4 animate-spin" />
                    ) : (
                      <span className="font-semibold">{i + 1}</span>
                    )}
                  </span>
                  <div className="flex-1 min-w-0">
                    <span
                      className={cn(
                        'block text-sm font-semibold text-ink',
                        isCurrent ? 'text-forest' : 'text-muted',
                      )}
                    >
                      {s.key === 'completed' && failed
                        ? expired
                          ? 'Expired'
                          : 'Failed'
                        : s.label}
                    </span>
                    {isCurrent && (
                      <span className="text-xs text-muted">
                        ({expired ? 'Expired' : labelFor(uiStage)})
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          {jobQuery.isFetching && !done && !failed && (
            <p className="text-xs text-muted" aria-live="polite">
              Checking status…
            </p>
          )}
        </CardContent>
      </Card>

      {failed && (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>
            {expired ? 'Recipe job expired' : 'Recipe generation failed'}
          </AlertTitle>
          <AlertDescription>
            {job?.message ?? 'The job failed.'} You can upload another video.
          </AlertDescription>
          <div className="mt-3">
            <Button onClick={() => navigate('/upload')}>
              Upload another video
            </Button>
          </div>
        </Alert>
      )}

      {recipeQuery.isLoading && done && (
        <Card className="shadow-soft">
          <CardContent className="py-8 text-center">
            <Loader2Icon className="size-8 text-forest mx-auto animate-spin mb-3" />
            <p className="text-muted text-sm">Loading recipe…</p>
          </CardContent>
        </Card>
      )}

      {done && recipeQuery.data && (
        <>
          <Card className="shadow-soft">
            <CardHeader>
              <CardTitle>{recipeQuery.data.title}</CardTitle>
              {recipeQuery.data.summary && (
                <CardDescription className="text-sm text-muted leading-relaxed">
                  {recipeQuery.data.summary}
                </CardDescription>
              )}
            </CardHeader>
            <CardContent className="space-y-5">
              {recipeQuery.data.warnings.length > 0 && (
                <Alert>
                  <AlertCircleIcon />
                  <AlertTitle>Notes</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4 space-y-1 text-sm">
                      {recipeQuery.data.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {recipeQuery.data.playbackUrl && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Play className="size-5 text-forest" />
                    <h2 className="text-lg font-bold">Video</h2>
                  </div>
                  <div className="relative w-full aspect-video bg-black radius-lg overflow-hidden shadow-card">
                    <video
                      ref={videoRef}
                      controls
                      playsInline
                      preload="metadata"
                      src={recipeQuery.data.playbackUrl}
                      onError={(event) =>
                        setFailedPlayback(event.currentTarget.src)
                      }
                      className="w-full h-full object-cover"
                    >
                      <track kind="captions" />
                    </video>
                    {failedPlayback === recipeQuery.data.playbackUrl && (
                      <div className="absolute inset-0 flex items-center justify-center bg-black/80 radius-lg">
                        <div className="text-center text-white">
                          <p>Video unavailable. The playback link may have expired.</p>
                          <Button
                            disabled={recipeQuery.isFetching}
                            onClick={async () => {
                              const result = await recipeQuery.refetch()
                              if (result.isSuccess) {
                                setFailedPlayback(null)
                                videoRef.current?.load()
                              }
                            }}
                            className="mt-3 radius-lg bg-forest text-white px-4 py-2"
                          >
                            Refresh video link
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-muted text-center">
                    Tap a step timestamp below to jump to that moment.
                  </p>
                </div>
              )}

              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Leaf className="size-5 text-forest" />
                  <h2 className="text-lg font-bold">Ingredients</h2>
                </div>
                <ul className="space-y-2">
                  {recipeQuery.data.ingredients.map((ing, i) => {
                    const edit = edits[String(i)]
                    const quantity =
                      edit?.quantity ??
                      (ing.quantity === null ? '' : String(ing.quantity))
                    const unit = edit?.unit ?? ing.unit ?? ''
                    const uncertain = ing.measurementStatus !== 'stated'
                    const edited =
                      !!edit && (edit.quantity !== '' || edit.unit !== '')
                    return (
                      <li
                        key={i}
                        className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 shadow-card radius-lg"
                      >
                        <div className="flex items-start gap-3">
                          <div className="flex-shrink-0 w-10 h-10 radius-lg bg-forest/10 flex items-center justify-center text-forest font-semibold text-sm">
                            {ing.name.charAt(0).toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="font-semibold text-ink">
                              {ing.name}
                            </div>
                            <div className="text-sm text-muted mt-0.5">
                              {[quantity, unit]
                                .filter((v) => v !== '')
                                .join(' ') || 'Amount unknown'}
                              {' · '}
                              <span className={`text-xs font-semibold uppercase ${uncertain ? 'text-terracotta' : 'text-forest'}`}>
                                {ing.measurementStatus}
                              </span>
                              {edited ? ' · edited locally' : ''}
                            </div>
                            {ing.originalText && (
                              <div className="text-sm text-muted mt-1 italic">
                                “{ing.originalText}”
                              </div>
                            )}
                          </div>
                        </div>
                        {uncertain && (
                          <div className="mt-4 grid gap-3 sm:grid-cols-2">
                            <div>
                              <label className="block text-xs font-semibold text-muted mb-1">
                                Quantity
                              </label>
                              <Input
                                value={quantity}
                                onChange={(e) =>
                                  updateEdit(i, 'quantity', e.target.value)
                                }
                                inputMode="decimal"
                                placeholder="Quantity"
                                aria-label={`${ing.name} quantity`}
                                className="radius-md"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-semibold text-muted mb-1">
                                Unit
                              </label>
                              <Input
                                value={unit}
                                onChange={(e) =>
                                  updateEdit(i, 'unit', e.target.value)
                                }
                                placeholder="Unit"
                                aria-label={`${ing.name} unit`}
                                className="radius-md"
                              />
                            </div>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>

              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Clock className="size-5 text-forest" />
                  <h2 className="text-lg font-bold">Steps</h2>
                </div>
                <ol className="space-y-3">
                  {recipeQuery.data.steps.map((step) => (
                    <li
                      key={step.stepNumber}
                      className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 shadow-card radius-lg"
                    >
                      <div className="flex items-start gap-3">
                        <div className="flex-shrink-0 w-10 h-10 radius-pill bg-forest text-white flex items-center justify-center text-sm font-bold">
                          {step.stepNumber}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-ink leading-relaxed">
                            {step.instruction}
                          </p>
                          <div className="mt-2 flex items-start gap-2 text-xs text-muted">
                            {typeof step.timestampSeconds === 'number' ? (
                              recipeQuery.data.playbackUrl ? (
                                <button
                                  type="button"
                                  className="flex items-center gap-1 underline underline-offset-2 text-forest font-semibold hover:underline"
                                  onClick={() =>
                                    seekTo(step.timestampSeconds as number)
                                  }
                                >
                                  <Play className="size-3.5" />
                                  Jump to {formatTime(
                                    step.timestampSeconds as number,
                                  )}
                                </button>
                              ) : (
                                <span>
                                  Timestamp: {formatTime(
                                    step.timestampSeconds,
                                  )} (video unavailable)
                                </span>
                              )
                            ) : (
                              <span>Timestamp: not available</span>
                            )}
                            {step.visualCue && (
                              <>
                                <span className="w-px bg-[var(--color-border)] h-3 mx-1.5" />
                                <span>Cue: {step.visualCue}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>

              <div className="flex flex-col sm:flex-row gap-3 pt-4 border-t border-[var(--color-border)]">
                <Button
                  onClick={downloadRecipe}
                  className="flex-1"
                >
                  Download PDF
                </Button>
                <Button
                  variant="outline"
                  onClick={() => navigate('/upload')}
                  className="flex-1"
                >
                  Upload another
                </Button>
              </div>
            </CardContent>
          </Card>
        </>
      )}

      {!recipeQuery.data && !done && !failed && (
        <div>
          <Button variant="outline" onClick={() => navigate('/upload')}>
            Back to upload
          </Button>
        </div>
      )}
    </section>
  )
}

function cn(...classes: (string | boolean | undefined | null)[]): string {
  return classes.filter(Boolean).join(' ')
}
