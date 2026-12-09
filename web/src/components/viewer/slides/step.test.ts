import { describe, expect, it } from 'vitest'

import { createSwipe, presentSlide, stepShow, stepSlide } from './step'

const deck = { slides: [false, true, true, false, true].map((hidden) => ({ hidden })) } as unknown as Parameters<typeof stepSlide>[0]

describe('stepSlide', () => {
  it('walks every slide while browsing', () => {
    expect(stepSlide(deck, 0, 1, false)).toBe(1)
    expect(stepSlide(deck, 1, -1, false)).toBe(0)
  })

  it('skips the hidden ones while presenting, and stays at either end', () => {
    expect(stepSlide(deck, 0, 1, true)).toBe(3)
    expect(stepSlide(deck, 3, -1, true)).toBe(0)
    // Only hidden slides after the last shown one: nowhere to go.
    expect(stepSlide(deck, 3, 1, true)).toBe(3)
    expect(stepSlide(deck, 0, -1, true)).toBe(0)
  })
})

describe('presentSlide', () => {
  it('advances off a hidden slide when entering presenting', () => {
    expect(presentSlide(deck, 0)).toBe(0)
    expect(presentSlide(deck, 1)).toBe(3)
    // Past the last shown slide, falls back to the first shown slide.
    expect(presentSlide(deck, 4)).toBe(0)
    const allHidden = { slides: [{ hidden: true }, { hidden: true }] } as unknown as Parameters<typeof presentSlide>[0]
    expect(presentSlide(allHidden, 1)).toBe(1)
  })
})

describe('stepShow', () => {
  it('resets endedAt after jumping back to the start so the final slide is not skipped on a second pass', () => {
    const three = { slides: [{ hidden: false }, { hidden: false }, { hidden: false }] } as unknown as Parameters<typeof stepShow>[0]
    // Reach the end screen from the last slide (index 2).
    const atEnd = stepShow(three, 2, -1, 1)
    expect(atEnd).toEqual({ slide: 2, endedAt: 2, stop: false })

    // User presses Home externally: slide becomes 0 while endedAt was 2.
    const pass2Step1 = stepShow(three, 0, atEnd.endedAt, 1)
    expect(pass2Step1).toEqual({ slide: 1, endedAt: -1, stop: false })
    const pass2Step2 = stepShow(three, 1, pass2Step1.endedAt, 1)
    expect(pass2Step2).toEqual({ slide: 2, endedAt: -1, stop: false })
    // Slide 2 is shown again; one more forward enters the end screen, then stops.
    const endAgain = stepShow(three, 2, pass2Step2.endedAt, 1)
    expect(endAgain).toEqual({ slide: 2, endedAt: 2, stop: false })
    expect(stepShow(three, 2, endAgain.endedAt, 1)).toEqual({ slide: 2, endedAt: -1, stop: true })
  })
})

describe('createSwipe', () => {
  it('suppresses the synthetic click after a horizontal swipe without eating a later tap', () => {
    const swipe = createSwipe()
    swipe.down(true, 'touch', true, 1, 300, 200)
    expect(swipe.up(1, 80, 205, 100)).toBe(1)
    // Immediately following synthetic click is consumed once.
    expect(swipe.consumeClick(110)).toBe(true)
    expect(swipe.consumeClick(115)).toBe(false)

    // A swipe that synthesises no click, followed immediately by a real tap:
    // the tap's pointerdown clears the swipe guard so its click goes through.
    swipe.down(true, 'touch', true, 2, 80, 200)
    expect(swipe.up(2, 260, 200, 200)).toBe(-1)
    swipe.down(true, 'touch', true, 3, 250, 200)
    expect(swipe.up(3, 252, 201, 250)).toBe(0)
    expect(swipe.consumeClick(255)).toBe(false)

    // Mouse drags never fire a swipe or consume clicks.
    swipe.down(true, 'mouse', true, 4, 300, 200)
    expect(swipe.up(4, 50, 200, 300)).toBe(0)
    expect(swipe.consumeClick(305)).toBe(false)
  })
})
