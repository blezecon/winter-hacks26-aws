import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import JobPage from './JobPage'

const getJobStatus = vi.fn()
const getRecipe = vi.fn()
const patchHistory = vi.fn()
const getHistory = vi.fn()
const downloadRecipePdf = vi.fn()

vi.mock('../lib/api', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    getJobStatus: (...args: unknown[]) => getJobStatus(...args),
    getRecipe: (...args: unknown[]) => getRecipe(...args),
  }
})

vi.mock('../lib/storage/history', () => ({
  getHistory: (...args: unknown[]) => getHistory(...args),
  patchHistory: (...args: unknown[]) => patchHistory(...args),
}))

vi.mock('../lib/pdf/recipePdf', () => ({
  downloadRecipePdf: (...args: unknown[]) => downloadRecipePdf(...args),
}))

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/jobs/job-1']}>
        <Routes>
          <Route path="/jobs/:jobId" element={<JobPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('JobPage', () => {
  beforeEach(() => {
    getJobStatus.mockReset()
    getRecipe.mockReset()
    patchHistory.mockReset()
    getHistory.mockReset()
    downloadRecipePdf.mockReset()
    getHistory.mockResolvedValue({
      jobId: 'job-1',
      jobAccessToken: 'a'.repeat(64),
      title: 'Saved job',
      status: 'processing',
      createdAt: '',
      updatedAt: '',
    })
    patchHistory.mockResolvedValue(null)
  })

  it('shows expiration without fetching a recipe', async () => {
    getJobStatus.mockResolvedValue({
      jobId: 'job-1',
      status: 'expired',
      stage: 'upload',
    })
    renderPage()
    expect(await screen.findByText('Recipe job expired')).toBeInTheDocument()
    expect(getJobStatus).toHaveBeenCalledWith('job-1', 'a'.repeat(64))
    expect(getRecipe).not.toHaveBeenCalled()
  })

  it('polls status and renders recipe when completed', async () => {
    getJobStatus.mockResolvedValue({
      jobId: 'job-1',
      status: 'completed',
      stage: 'recipe_generation',
      progressPercent: 100,
      message: 'Done',
      updatedAt: new Date().toISOString(),
    })
    getRecipe.mockResolvedValue({
      jobId: 'job-1',
      title: 'Mock Pancakes',
      summary: 'Tasty',
      ingredients: [
        {
          name: 'Egg',
          quantity: 2,
          unit: null,
          measurementStatus: 'stated',
          originalText: '2 eggs',
        },
      ],
      steps: [
        {
          stepNumber: 1,
          instruction: 'Mix.',
          timestampSeconds: 5,
          visualCue: null,
        },
      ],
      playbackUrl: null,
      warnings: [],
    })

    renderPage()

    expect(
      await screen.findByRole('heading', { name: 'Mock Pancakes' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Egg')).toBeInTheDocument()
    expect(screen.getByText('Mix.')).toBeInTheDocument()
    await waitFor(() =>
      expect(getRecipe).toHaveBeenCalledWith('job-1', 'a'.repeat(64)),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
    expect(downloadRecipePdf).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Mock Pancakes' }),
      expect.any(Object),
    )
  })

  it('jumps video to timestamp when clicked', async () => {
    getJobStatus.mockResolvedValue({
      jobId: 'job-1',
      status: 'completed',
      stage: 'recipe_generation',
      progressPercent: 100,
      message: 'Done',
      updatedAt: new Date().toISOString(),
    })
    getRecipe.mockResolvedValue({
      jobId: 'job-1',
      title: 'Toast',
      playbackUrl: 'https://example.com/video.mp4',
      summary: null,
      ingredients: [],
      steps: [
        {
          stepNumber: 1,
          instruction: 'Boil water',
          timestampSeconds: 65,
          visualCue: 'steam',
        },
      ],
      warnings: [],
      createdAt: new Date().toISOString(),
    })

    const play = vi.fn().mockResolvedValue(undefined)
    const playSpy = vi
      .spyOn(window.HTMLMediaElement.prototype, 'play')
      .mockImplementation(play)

    const { container } = renderPage()
    const btn = await screen.findByRole('button', { name: /jump to 1:05/i })
    const video = container.querySelector('video') as HTMLVideoElement
    fireEvent.click(btn)
    expect(video.currentTime).toBe(65)
    expect(play).toHaveBeenCalled()
    const load = vi
      .spyOn(window.HTMLMediaElement.prototype, 'load')
      .mockImplementation(() => {})
    fireEvent.error(video)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh video link' }))
    await waitFor(() => expect(load).toHaveBeenCalled())
    expect(getRecipe).toHaveBeenCalledTimes(2)
    playSpy.mockRestore()
  })

  it('stores uncertain ingredient edits locally', async () => {
    getJobStatus.mockResolvedValue({
      jobId: 'job-1',
      status: 'completed',
      stage: 'recipe_generation',
      progressPercent: 100,
      message: 'Done',
      updatedAt: new Date().toISOString(),
    })
    getRecipe.mockResolvedValue({
      jobId: 'job-1',
      title: 'Toast',
      playbackUrl: null,
      summary: null,
      ingredients: [
        {
          name: 'Salt',
          quantity: null,
          unit: 'tsp',
          measurementStatus: 'estimated',
          originalText: 'a pinch',
        },
      ],
      steps: [],
      warnings: [],
      createdAt: new Date().toISOString(),
    })

    renderPage()
    const qty = await screen.findByLabelText('Salt quantity')
    fireEvent.change(qty, { target: { value: '2' } })
    expect(screen.getByLabelText('Salt unit')).toHaveValue('tsp')
    expect(screen.getByText(/edited locally/i)).toBeInTheDocument()
    expect(localStorage.getItem('chopframe:ingredient-edits:job-1')).toContain(
      '"quantity":"2"',
    )
  })
})
