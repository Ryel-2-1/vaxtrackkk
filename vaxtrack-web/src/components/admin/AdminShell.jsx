import { Suspense, useEffect, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { AdminSidebar } from "./AdminSidebar";
import OfflineNotice from "../shell/OfflineNotice";
import LogoutConfirmation from "../shell/LogoutConfirmation";
import AdminAlertsBell from "./AdminAlertsBell";
import { TOPBAR_ACTIONS_ID, TOPBAR_INFO_ID } from "../ui/TopbarSlot";
import { adminWrapperClassFor } from "./adminShellClasses";
import { preloadRolePages } from "../../services/routePreload";
import "./AdminLayout.css";

/**
 * Persistent Admin shell.
 *
 * Rendered ONCE as the parent layout route for every /admin/* page, so the
 * sidebar (and its mobile drawer) mount once and stay put across navigation —
 * pages swap through the <Outlet/> only. Previously each admin page rendered its
 * own `.inventory-page` wrapper + <AdminSidebar>, so the rail unmounted and
 * "reset" on every click.
 *
 * The wrapper class is chosen per route (adminShellClasses.js) so the existing
 * shell CSS still applies unchanged. The
 * sidebar and the page's own <main> stay DIRECT children of `.inventory-page`
 * (no wrapper div around the Outlet), so every `.inventory-page > …` and
 * `.adl-root > .adx-main` selector keeps matching.
 */
// The page title shown in the shared top bar — the same pattern the Sales Rep
// and Dispatcher shells use. The top bar owns each page's <h1> (DESIGN.md ›
// Layout), so admin pages no longer render their own large heading.
const ROUTE_TITLE = {
  "/admin": "Dashboard",
  "/admin/inventory": "Inventory",
  "/admin/add-stock": "Add Stock",
  "/admin/add-vaccine": "Add Vaccine",
  "/admin/allocation": "Stock Allocation",
  "/admin/order-history": "Order History",
  "/admin/deliveries": "Deliveries",
  "/admin/live-tracking": "Live Tracking",
  "/admin/delivery-calendar": "Delivery Calendar",
  "/admin/riders": "Riders",
  "/admin/alerts": "Alerts",
  "/admin/analytics": "Analytics",
  "/admin/ai-inventory-analytics": "Inventory Forecast",
  "/admin/settings": "Settings",
  "/admin/clinics": "Clinics",
  "/admin/invoices": "Invoices",
  "/admin/audit-trail": "Audit Trail",
};

function adminTitleFor(pathname) {
  if (ROUTE_TITLE[pathname]) return ROUTE_TITLE[pathname];
  if (pathname.startsWith("/admin/invoices/")) return "Invoice";
  return "Admin";
}

function AdminShell() {
  const navigate = useNavigate();
  const location = useLocation();

  const [confirmLogout, setConfirmLogout] = useState(false);
  const handleLogout = () => setConfirmLogout(true);

  useEffect(() => preloadRolePages("admin"), []);

  return (
    <div className={adminWrapperClassFor(location.pathname)}>
      <AdminSidebar onLogout={handleLogout} />
      {/* Portalled to <body>: not a child of this layout. */}
      <OfflineNotice />

      {/* The shared top bar (same as Sales Rep and Dispatcher). Fixed beside
          the rail, like the rail itself, so the page's own <main> remains the
          direct flex child the existing admin page CSS expects. Admin has no
          global search; the bell counts unread system alerts. */}
      <header className="m-topbar admin-shell-topbar">
        <div className="m-topbar-heading">
          <h1 className="m-topbar-title">{adminTitleFor(location.pathname)}</h1>
          {/* A page's "About this page" hint and its own actions are portalled
              into these two empty spans (components/ui/TopbarSlot.jsx). */}
          <span id={TOPBAR_INFO_ID} className="m-topbar-info" />
        </div>
        <div className="m-topbar-actions">
          <div id={TOPBAR_ACTIONS_ID} className="m-topbar-page-actions" />
          <AdminAlertsBell />
        </div>
      </header>

      {/* No wrapper div here on purpose: the page's own <main> must stay a
          direct flex child of `.inventory-page`. The Suspense fallback is scoped
          to the content area so a lazy chunk load never blanks the sidebar; the
          per-page entrance animation is applied to `.inventory-page > main` in
          shell-transitions.css (a fresh <main> mounts on each navigation). */}
      <Suspense
        key={location.pathname}
        fallback={
          <div className="route-view-fallback" role="status" aria-live="polite">
            <span className="rv-spinner" aria-hidden="true" />
            <span>Loading…</span>
          </div>
        }
      >
        <Outlet />
      </Suspense>
      {confirmLogout && (
        <LogoutConfirmation
          onCancel={() => setConfirmLogout(false)}
          onSignedOut={() => navigate("/login", { replace: true })}
        />
      )}
    </div>
  );
}

export default AdminShell;
