import { jsPDF } from 'jspdf'
import type { RecipeResponse } from '../api/schemas'

type IngredientEdits = Record<string, { quantity: string; unit: string }>

const PAGE_W = 210
const PAGE_H = 297
const MARGIN = 18
const CONTENT_W = PAGE_W - MARGIN * 2
const FOREST: [number, number, number] = [22, 101, 52]
const INK: [number, number, number] = [23, 37, 84]
const MUTED: [number, number, number] = [100, 116, 139]
const LINE: [number, number, number] = [219, 227, 239]

function formatTime(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const rest = Math.floor(seconds % 60)
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

function slug(title: string) {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'recipe'
  )
}

export function downloadRecipePdf(
  recipe: RecipeResponse,
  edits: IngredientEdits = {},
) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' })
  let y = 38

  function ensure(height: number) {
    if (y + height > PAGE_H - MARGIN) {
      doc.addPage()
      y = MARGIN
    }
  }

  function section(title: string) {
    ensure(20)
    doc.setFillColor(...FOREST)
    doc.roundedRect(MARGIN, y - 7, CONTENT_W, 12, 2, 2, 'F')
    doc.setTextColor(255, 255, 255)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(10)
    doc.text(title.toUpperCase(), MARGIN + 4, y + 1)
    y += 18
  }

  function paragraph(text: string) {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(10)
    doc.setTextColor(...INK)
    const lines = doc.splitTextToSize(text, CONTENT_W) as string[]
    for (const line of lines) {
      ensure(6)
      doc.text(line, MARGIN, y)
      y += 5
    }
    y += 3
  }

  doc.setFillColor(...FOREST)
  doc.rect(0, 0, PAGE_W, 29, 'F')
  doc.setTextColor(255, 255, 255)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(9)
  doc.text('ANDAZ SE · RECIPE', MARGIN, 10)
  const generated = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
  }).format(new Date())
  doc.text(generated, PAGE_W - MARGIN, 10, { align: 'right' })
  doc.setFontSize(18)
  const titleLines = (doc.splitTextToSize(recipe.title, CONTENT_W) as string[]).slice(0, 2)
  doc.text(titleLines, MARGIN, 21)

  doc.setTextColor(...MUTED)
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.text(`Job ${recipe.jobId.slice(0, 8)}`, MARGIN, y)
  y += 9

  if (recipe.summary) paragraph(recipe.summary)

  section('Ingredients')
  recipe.ingredients.forEach((ingredient, index) => {
    const edit = edits[String(index)]
    const quantity = edit?.quantity ?? (ingredient.quantity == null ? '' : String(ingredient.quantity))
    const unit = edit?.unit ?? ingredient.unit ?? ''
    const amount = [quantity, unit].filter(Boolean).join(' ') || 'Amount unknown'
    const line = `${ingredient.name} — ${amount} (${ingredient.measurementStatus})`
    const lines = doc.splitTextToSize(line, CONTENT_W - 4) as string[]
    const originalLines = ingredient.originalText
      ? (doc.splitTextToSize(`“${ingredient.originalText}”`, CONTENT_W - 4) as string[])
      : []
    ensure(lines.length * 5 + originalLines.length * 4.5 + 6)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(10)
    doc.setTextColor(...INK)
    doc.text(lines, MARGIN + 2, y)
    y += lines.length * 5
    if (originalLines.length) {
      doc.setFont('helvetica', 'italic')
      doc.setFontSize(8)
      doc.setTextColor(...MUTED)
      doc.text(originalLines, MARGIN + 2, y)
      y += originalLines.length * 4.5
    }
    doc.setDrawColor(...LINE)
    doc.line(MARGIN, y, PAGE_W - MARGIN, y)
    y += 6
  })

  section('Steps')
  recipe.steps.forEach((step) => {
    const lines = doc.splitTextToSize(step.instruction, CONTENT_W - 15) as string[]
    const details: string[] = []
    if (typeof step.timestampSeconds === 'number') {
      const end = typeof step.endSeconds === 'number' ? `–${formatTime(step.endSeconds)}` : ''
      details.push(`${formatTime(step.timestampSeconds)}${end}`)
    }
    if (step.visualCue) details.push(`Cue: ${step.visualCue}`)
    if (step.needsConfirmation) details.push('Needs confirmation')
    const detailLines = details.length
      ? (doc.splitTextToSize(details.join(' · '), CONTENT_W - 15) as string[])
      : []
    ensure(lines.length * 5 + detailLines.length * 4.5 + 6)
    doc.setFillColor(...FOREST)
    doc.circle(MARGIN + 5, y - 1, 4.5, 'F')
    doc.setTextColor(255, 255, 255)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(9)
    doc.text(String(step.stepNumber), MARGIN + 5, y + 0.5, { align: 'center' })
    doc.setTextColor(...INK)
    doc.setFontSize(11)
    doc.text(lines, MARGIN + 15, y)
    y += lines.length * 5

    if (detailLines.length) {
      doc.setFont('helvetica', 'normal')
      doc.setFontSize(9)
      doc.setTextColor(...MUTED)
      doc.text(detailLines, MARGIN + 15, y)
      y += detailLines.length * 4.5
    }
    y += 6
  })

  if (recipe.warnings?.length) {
    section('Notes')
    recipe.warnings.forEach((warning) => paragraph(`• ${warning}`))
  }

  const pages = doc.getNumberOfPages()
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8)
    doc.setTextColor(...MUTED)
    doc.text('Generated by Andaaz Se', MARGIN, PAGE_H - 10)
    doc.text(`${page} / ${pages}`, PAGE_W - MARGIN, PAGE_H - 10, { align: 'right' })
  }

  doc.save(`${slug(recipe.title)}.pdf`)
}
