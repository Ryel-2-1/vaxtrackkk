import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import InfoHint from "./InfoHint";
import useMediaQuery from "./useMediaQuery";

/** Ids of the two empty mount points the role shell's top bar renders. */
export const TOPBAR_INFO_ID = "topbar-page-info";
export const TOPBAR_ACTIONS_ID = "topbar-page-actions";

// The shell's mount point by id. When a page renders in the same pass as the
// shell (a page module that is already loaded), the element does not exist
// yet; checking again one frame after commit picks it up.
const recheckNextFrame = (onChange) => {
  if (typeof window === "undefined") return () => {};
  const id = window.requestAnimationFrame(onChange);
  return () => window.cancelAnimationFrame(id);
};
function useMountPoint(id) {
  return useSyncExternalStore(
    recheckNextFrame,
    () => (typeof document !== "undefined" ? document.getElementById(id) : null),
    () => null
  );
}

/**
 * Puts a page's "About this page" hint beside the top-bar title, and its
 * page-level actions at the right of the top bar, so the content area starts
 * with the page's own data instead of a row of buttons.
 *
 * Below 900px the top bar has no room, so the actions stay at the top of the
 * content. A shell without the mount points (or a page rendered on its own,
 * as in tests) gets the same inline header.
 *
 * The page keeps owning the controls: they are React-portalled, so their
 * handlers, state and focus behaviour are the page's own.
 */
export default function TopbarSlot({ info, infoLabel = "About this page", children }) {
  const wide = useMediaQuery("(min-width: 901px)");
  const infoTarget = useMountPoint(TOPBAR_INFO_ID);
  const actionsTarget = useMountPoint(TOPBAR_ACTIONS_ID);

  const hint = info ? <InfoHint label={infoLabel}>{info}</InfoHint> : null;
  const actions = children ? <div className="qc-page-actions">{children}</div> : null;

  const inlineInfo = hint && !infoTarget;
  const inlineActions = actions && (!actionsTarget || !wide);
  return (
    <>
      {hint && infoTarget && createPortal(hint, infoTarget)}
      {actions && actionsTarget && wide && createPortal(actions, actionsTarget)}
      {(inlineInfo || inlineActions) && (
        <header className="qc-page-intro">
          {inlineInfo && hint}
          {inlineActions && actions}
        </header>
      )}
    </>
  );
}
