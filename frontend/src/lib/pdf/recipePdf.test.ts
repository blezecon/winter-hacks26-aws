import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RecipeResponse } from '../api/schemas'

const pdf = vi.hoisted(() => ({
  save: vi.fn(),
  text: vi.fn(),
  addPage: vi.fn(),
  setPage: vi.fn(),
  splitTextToSize: vi.fn((value: string | string[]) =>
    Array.isArray(value) ? value : [value],
  ),
}))

vi.mock('jspdf', () => ({
  jsPDF: class {
    setFont = vi.fn()
    setFontSize = vi.fn()
    setTextColor = vi.fn()
    setFillColor = vi.fn()
    setDrawColor = vi.fn()
    rect = vi.fn()
    roundedRect = vi.fn()
    line = vi.fn()
    circle = vi.fn()
    text = pdf.text
    splitTextToSize = pdf.splitTextToSize
    addPage = pdf.addPage
    setPage = pdf.setPage
    getNumberOfPages = () => 1
    save = pdf.save
  },
}))

import { downloadRecipePdf } from './recipePdf'

const recipe: RecipeResponse = {
  jobId: '00000000-0000-4000-8000-000000000000',
  title: 'Chicken Stir-Fry',
  ingredients: [
    {
      name: 'Chicken',
      quantity: null,
      unit: null,
      measurementStatus: 'unknown',
      originalText: null,
    },
  ],
  steps: [
    {
      stepNumber: 1,
      instruction: 'Heat a wok.',
      timestampSeconds: 0,
      endSeconds: 1,
      visualCue: 'Wok on stove',
      needsConfirmation: false,
    },
  ],
  playbackUrl: null,
  summary: null,
  warnings: [],
}

describe('downloadRecipePdf', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('saves a named PDF containing the recipe and edits', () => {
    downloadRecipePdf(recipe, { '0': { quantity: '2', unit: 'tbsp' } })

    expect(pdf.save).toHaveBeenCalledWith('chicken-stir-fry.pdf')
    const printed = pdf.text.mock.calls.flat().map(String).join(' ')
    expect(printed).toContain('Chicken Stir-Fry')
    expect(printed).toContain('Chicken — 2 tbsp (unknown)')
    expect(printed).toContain('Heat a wok.')
    expect(printed).toContain('Cue: Wok on stove')
  })

  it('paginates long recipes', () => {
    downloadRecipePdf({
      ...recipe,
      ingredients: Array.from({ length: 40 }, (_, i) => ({
        name: `Ingredient ${i}`,
        quantity: null,
        unit: null,
        measurementStatus: 'unknown',
        originalText: null,
      })),
      steps: Array.from({ length: 40 }, (_, i) => ({
        stepNumber: i + 1,
        instruction: `Step ${i}`,
        timestampSeconds: null,
        endSeconds: null,
        visualCue: null,
        needsConfirmation: false,
      })),
    })

    expect(pdf.addPage).toHaveBeenCalled()
  })
})
