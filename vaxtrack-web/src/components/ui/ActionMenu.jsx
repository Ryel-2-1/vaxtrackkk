import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import "./ActionMenu.css";

const MenuContext = createContext(null);
const menuItems = (menu) => [...(menu?.querySelectorAll('[role="menuitem"]:not(:disabled)') || [])];

/**
 * A "More" button that opens a short menu of secondary page actions, so a
 * page shows one primary action instead of a row of equal buttons.
 *
 * Keyboard: Enter/Space/ArrowDown open it on the first item, ArrowUp/Down move,
 * Home/End jump, Escape or Tab close it and return focus to the button.
 */
export default function ActionMenu({ label = "More", children }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const id = useId();

  const items = () => menuItems(menuRef.current);
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return undefined;
    menuItems(menuRef.current)[0]?.focus();
    const onDown = (e) => {
      if (!menuRef.current?.contains(e.target) && !triggerRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onMenuKey = (e) => {
    const list = items();
    const at = list.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "Tab") close(false);
    else if (e.key === "ArrowDown") { e.preventDefault(); list[(at + 1) % list.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(at - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); list.at(-1)?.focus(); }
  };

  return (
    <div className="qc-menu">
      <button
        ref={triggerRef}
        type="button"
        className="qc-btn qc-btn-secondary qc-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) { e.preventDefault(); setOpen(true); }
        }}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
        <span>{label}</span>
      </button>
      {open && (
        <div ref={menuRef} id={`${id}-menu`} role="menu" className="qc-menu-list" aria-label={label} onKeyDown={onMenuKey}>
          <MenuContext.Provider value={{ close, triggerRef }}>{children}</MenuContext.Provider>
        </div>
      )}
    </div>
  );
}

/**
 * One menu entry. `onClick` receives `{ currentTarget }` pointing at the More
 * button, so a handler that remembers its opener (to hand focus back when a
 * dialog closes) gets an element that is still on the page.
 */
export function MenuItem({ onClick, disabled = false, children }) {
  const ctx = useContext(MenuContext);
  return (
    <button
      type="button"
      role="menuitem"
      className="qc-menu-item"
      disabled={disabled}
      onClick={() => {
        const opener = ctx?.triggerRef.current;
        ctx?.close(false);
        onClick?.({ currentTarget: opener });
      }}
    >
      {children}
    </button>
  );
}
