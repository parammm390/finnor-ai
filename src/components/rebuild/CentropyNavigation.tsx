"use client"

import { ChevronDown, Menu, X } from "lucide-react"
import { usePathname } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { siteConfig } from "@/config/site"
import { CentropyMark } from "./CentropyMark"
import styles from "./CentropyNavigation.module.css"

const navigation = [
  {
    label: "Product",
    href: "/product",
    links: [
      ["Product overview", "/product"],
      ["Centropy Bots", "/product#bots"],
      ["Capabilities", "/capabilities"],
      ["Sample deal", "/product#northstar"],
    ],
  },
  { label: "How it works", href: "/how-it-works" },
  {
    label: "Resources",
    href: "/resources",
    links: [
      ["All resources", "/resources"],
      ["Operating glossary", "/resources/operating-glossary"],
      ["Handoff calculator", "/resources/operational-drag-estimator"],
      ["Deployment checklist", "/resources/deployment-readiness-checklist"],
      ["FAQ", "/faq"],
    ],
  },
  { label: "Pricing", href: "/pricing" },
  { label: "Trust", href: "/trust-safety" },
]

export default function CentropyNavigation() {
  const pathname = usePathname()
  const [expanded, setExpanded] = useState("")
  const clicked = useRef("")
  const [mobile, setMobile] = useState(false)
  const header = useRef<HTMLElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const collapse = useCallback(() => {
    clicked.current = ""
    setExpanded("")
  }, [])
  const close = useCallback(() => {
    collapse()
    setMobile(false)
  }, [collapse])
  useEffect(() => {
    if (!expanded && !mobile) return
    function outside(event: Event) {
      if (event.target instanceof Node && !header.current?.contains(event.target)) close()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return
      if (expanded) {
        trigger.current?.focus()
        collapse()
      } else {
        menu.current?.focus()
        close()
      }
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("focusin", outside)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("focusin", outside)
      document.removeEventListener("keydown", escape)
    }
  }, [expanded, mobile, collapse, close])

  return (
    <header className={styles.header} ref={header}>
      <div className={styles.bar}>
        <a className={styles.brand} href="/" aria-label="Centropy home">
          <CentropyMark />
          Centropy
        </a>
        <button
          type="button"
          ref={menu}
          aria-controls="public-menu"
          className={styles.menu}
          aria-expanded={mobile}
          onClick={() => (mobile ? close() : setMobile(true))}
          aria-label={mobile ? "Close navigation" : "Open navigation"}
        >
          {mobile ? <X /> : <Menu />}
        </button>
        <div id="public-menu" className={styles.drawer} data-open={mobile}>
          <nav aria-label="Primary navigation">
            {navigation.map(({ label, href, links }) => {
              const open = expanded === label
              const active = pathname === href || pathname?.startsWith(href + "/")
              return links ? (
                <div
                  key={href}
                  className={styles.group}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "mouse" && !mobile && !open) {
                      clicked.current = ""
                      setExpanded(label)
                      trigger.current = event.currentTarget.querySelector("button")
                    }
                  }}
                  onPointerLeave={(event) => {
                    if (
                      event.pointerType === "mouse" &&
                      !mobile &&
                      !event.currentTarget.contains(document.activeElement)
                    )
                      collapse()
                  }}
                  onBlur={(event) => {
                    if (open && !event.currentTarget.contains(event.relatedTarget)) collapse()
                  }}
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={"menu-" + label}
                    data-current={active}
                    onClick={(event) => {
                      trigger.current = event.currentTarget
                      if (open && (clicked.current === label || event.detail === 0 || mobile)) collapse()
                      else {
                        clicked.current = label
                        setExpanded(label)
                      }
                    }}
                  >
                    {label}
                    <ChevronDown size={14} strokeWidth={1.65} />
                  </button>
                  <div id={"menu-" + label} className={styles.pop} hidden={!open}>
                    {links.map(([name, url]) => (
                      <a href={url} onClick={close} key={url}>
                        {name}
                      </a>
                    ))}
                  </div>
                </div>
              ) : (
                <a key={href} href={href} onClick={close} aria-current={active ? "page" : undefined}>
                  {label}
                </a>
              )
            })}
          </nav>
          <div className={styles.entry}>
            <a href="/centropy/login">Sign in</a>
            <a href={siteConfig.calendlyLink} target="_blank" rel="noopener noreferrer">
              Book a demo
            </a>
          </div>
        </div>
      </div>
    </header>
  )
}
