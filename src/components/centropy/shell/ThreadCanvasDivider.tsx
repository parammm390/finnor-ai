"use client"

import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from "react"

const property = "--ct-thread-width"
const preference = "centropy:thread-canvas-width"
const dividerWidth = 8

function widthLimits(width: number) {
  return {
    min: Math.min(300, width * .48),
    max: width - dividerWidth - Math.min(320, width * .42),
  }
}

function percent(value: number, width: number) {
  return Math.round(value / width * 100)
}

export function ThreadCanvasDivider() {
  const handle = useRef<HTMLDivElement>(null)
  const gesture = useRef<{ id: number; before: string; start: number; offset: number; x: number } | null>(null)
  const frame = useRef(0)

  function announce(element: HTMLDivElement) {
    const group = element.parentElement
    const thread = element.previousElementSibling
    if (!(thread instanceof HTMLElement) || !group?.clientWidth) return
    const { min, max } = widthLimits(group.clientWidth)
    const measured = percent(thread.offsetWidth, group.clientWidth)
    element.setAttribute("aria-valuemin", String(percent(min, group.clientWidth)))
    element.setAttribute("aria-valuemax", String(percent(max, group.clientWidth)))
    element.setAttribute("aria-valuenow", String(measured))
    element.setAttribute("aria-valuetext", `Thread ${measured}%`)
  }

  function applyFromPointer(element: HTMLDivElement, x: number) {
    const group = element.parentElement
    if (!group?.clientWidth) return
    const bounds = group.getBoundingClientRect()
    const rtl = getComputedStyle(group).direction === "rtl"
    const px = (rtl ? bounds.right - x : x - bounds.left) - dividerWidth / 2
    setWidth(element, px)
  }

  function setWidth(element: HTMLDivElement, px: number) {
    const group = element.parentElement
    if (!group?.clientWidth) return
    const { min, max } = widthLimits(group.clientWidth)
    const ratio = Math.max(min, Math.min(max, px)) / group.clientWidth
    group.style.setProperty(property, `${(ratio * 100).toFixed(2)}%`)
    announce(element)
  }

  function save(value: string) {
    try {
      if (value) localStorage.setItem(preference, value)
      else localStorage.removeItem(preference)
    } catch { /* Resizing also works with browser storage disabled. */ }
  }

  function reset(element: HTMLDivElement) {
    element.parentElement?.style.removeProperty(property)
    announce(element)
    save("")
  }

  useLayoutEffect(() => {
    const element = handle.current
    const group = element?.parentElement
    if (!element || !group) return
    try {
      const saved = localStorage.getItem(preference)
      if (saved && /^\d{1,2}(\.\d{1,2})?%$/.test(saved) && parseFloat(saved) > 0) group.style.setProperty(property, saved)
    } catch { /* The default proportion requires no storage. */ }
    const observer = new ResizeObserver(() => announce(element))
    observer.observe(group)
    announce(element)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame.current)
      gesture.current = null
      delete group.dataset.resizing
    }
  }, [])

  function down(event: PointerEvent<HTMLDivElement>) {
    const element = event.currentTarget
    const group = element.parentElement
    if (!group || gesture.current || event.button !== 0 || !event.isPrimary) return
    const bounds = element.getBoundingClientRect()
    gesture.current = {
      id: event.pointerId,
      before: group.style.getPropertyValue(property),
      start: event.clientX,
      offset: event.clientX - bounds.left - bounds.width / 2,
      x: event.clientX,
    }
    group.dataset.resizing = "true"
    element.setPointerCapture(event.pointerId)
    element.focus({ preventScroll: true })
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (gesture.current?.id !== event.pointerId) return
    gesture.current.x = event.clientX
    if (frame.current) return
    const element = event.currentTarget
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      if (gesture.current) applyFromPointer(element, gesture.current.x - gesture.current.offset)
    })
  }

  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const current = gesture.current
    const element = event.currentTarget
    const group = element.parentElement
    if (!current || current.id !== event.pointerId || !group) return
    gesture.current = null
    cancelAnimationFrame(frame.current)
    frame.current = 0
    delete group.dataset.resizing
    if (commit) {
      if (event.clientX !== current.start || current.before !== group.style.getPropertyValue(property))
        applyFromPointer(element, event.clientX - current.offset)
      save(group.style.getPropertyValue(property))
    } else if (current.before) group.style.setProperty(property, current.before)
    else group.style.removeProperty(property)
    if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId)
    announce(element)
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const element = event.currentTarget
    const group = element.parentElement
    const thread = element.previousElementSibling
    if (!(thread instanceof HTMLElement) || !group?.clientWidth || gesture.current) return
    const { min, max } = widthLimits(group.clientWidth)
    const direction = getComputedStyle(group).direction === "rtl" ? -1 : 1
    const step = direction * (event.shiftKey ? 48 : 16)
    let px = thread.offsetWidth
    switch (event.key) {
      case "ArrowLeft": px -= step; break
      case "ArrowRight": px += step; break
      case "Home": px = min; break
      case "End": px = max; break
      case "Enter":
        event.preventDefault()
        reset(element)
        return
      default: return
    }
    event.preventDefault()
    setWidth(element, px)
    save(group.style.getPropertyValue(property))
  }

  return <div ref={handle} className="ct-split-divider" role="separator" tabIndex={0}
    aria-label="Resize Thread and Canvas" aria-orientation="vertical" aria-controls="ct-workspace-thread ct-workspace-canvas"
    title="Drag to resize. Double-click to reset."
    onPointerDown={down} onPointerMove={move} onPointerUp={event => finish(event, true)}
    onPointerCancel={event => finish(event, false)} onLostPointerCapture={event => finish(event, false)}
    onKeyDown={keyDown} onDoubleClick={event => reset(event.currentTarget)} />
}
