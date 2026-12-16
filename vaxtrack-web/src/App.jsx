import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";

// Login is the landing page — keep it eager so there's no first-paint flash.
import Login from "./pages/Login";
// Route guards gate rendering and are tiny — eager so protected routes resolve
// synchronously (only the page inside the Outlet is code-split).
import AdminRoute from "./components/AdminRoute";
import DispatcherRoute from "./components/DispatcherRoute";
import SalesRepRoute from "./components/SalesRepRoute";
import RouteFallback from "./components/RouteFallback";
import { rolePage } from "./services/routePreload";

import "./styles.css";

// Everything else is lazy-loaded per route, so the initial download is just the
// shell + login instead of every Admin/Sales-Rep/Dispatcher page (and Leaflet)
// at once. Each page becomes its own chunk. rolePage() also lets the role's shell
// fetch its pages in the background (services/routePreload.js).
const ForgotPassword = lazy(() => import("./pages/ForgotPassword"));
const Register = lazy(() => import("./pages/Register"));
const PendingApproval = lazy(() => import("./pages/PendingApproval"));
const AuthAction = lazy(() => import("./pages/AuthAction"));
const StyleGuide = lazy(() => import("./pages/StyleGuide"));

const AdminShell = lazy(() => import("./components/admin/AdminShell"));
const AdminDashboard = rolePage("admin", () => import("./pages/admin/AdminDashboard"));
const Inventory = rolePage("admin", () => import("./pages/admin/Inventory"));
const AddStock = rolePage("admin", () => import("./pages/admin/AddStock"));
const AddVaccine = rolePage("admin", () => import("./pages/admin/AddVaccine"));
const AdminAllocation = rolePage("admin", () => import("./pages/admin/AdminAllocation"));
const AdminOrderHistory = rolePage("admin", () => import("./pages/admin/AdminOrderHistory"));
const Deliveries = rolePage("admin", () => import("./pages/admin/Deliveries"));
const AdminLiveTracking = rolePage("admin", () => import("./pages/admin/AdminLiveTracking"));
const AdminDeliveryCalendar = rolePage("admin", () => import("./pages/admin/AdminDeliveryCalendar"));
const Riders = rolePage("admin", () => import("./pages/admin/Riders"));
const Alerts = rolePage("admin", () => import("./pages/admin/Alerts"));
const Analytics = rolePage("admin", () => import("./pages/admin/Analytics"));
const AiInventoryAnalytics = rolePage("admin", () => import("./pages/admin/AiInventoryAnalytics"));
const Settings = rolePage("admin", () => import("./pages/admin/Settings"));
const Clinics = rolePage("admin", () => import("./pages/admin/Clinics"));
const Invoices = rolePage("admin", () => import("./pages/admin/Invoices"));
const AuditTrail = rolePage("admin", () => import("./pages/admin/AuditTrail"));
const InvoiceEditor = rolePage("admin", () => import("./pages/admin/InvoiceEditor"));

const SalesRepShell = lazy(() => import("./pages/salesRep/SalesRepShell"));
const SalesRepDashboard = rolePage("salesrep", () => import("./pages/salesRep/SalesRepDashboard"));
const SalesRepInventory = rolePage("salesrep", () => import("./pages/salesRep/SalesRepInventory"));
const SalesRepRequestOrder = rolePage("salesrep", () => import("./pages/salesRep/SalesRepRequestOrder"));
const SalesRepPlaceOrder = rolePage("salesrep", () => import("./pages/salesRep/SalesRepPlaceOrder"));
const SalesRepOrderConfirmation = rolePage("salesrep", () => import("./pages/salesRep/SalesRepOrderConfirmation"));
const SalesRepOrderTracking = rolePage("salesrep", () => import("./pages/salesRep/SalesRepOrderTracking"));
const SalesRepLiveMonitoring = rolePage("salesrep", () => import("./pages/salesRep/SalesRepLiveMonitoring"));
const SalesRepOrderHistory = rolePage("salesrep", () => import("./pages/salesRep/SalesRepOrderHistory"));
const SalesRepAlerts = rolePage("salesrep", () => import("./pages/salesRep/SalesRepAlerts"));
const SalesRepSettings = rolePage("salesrep", () => import("./pages/salesRep/SalesRepSettings"));

const DispatcherLayout = lazy(() => import("./pages/dispatcher/DispatcherLayout"));
const DispatcherDashboard = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherDashboard"));
const DispatcherSchedule = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherSchedule"));
const DispatcherAssignRider = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherAssignRider"));
const DispatcherShipments = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherShipments"));
const DispatcherCargoLoading = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherCargoLoading"));
const DispatcherGeofence = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherGeofence"));
const DispatcherLiveTracking = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherLiveTracking"));
const DispatcherSettings = rolePage("dispatcher", () => import("./pages/dispatcher/DispatcherSettings"));

function App() {
  return (
    <BrowserRouter>
      {/* One Suspense boundary for all code-split routes. The fallback is a
          fixed, layout-stable loader so navigation never shifts content. */}
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/" element={<Navigate to="/login" replace />} />

          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/register" element={<Register />} />
          <Route path="/pending" element={<PendingApproval />} />
          {/* Firebase email links (verify, set/reset password): services/authAction.js */}
          <Route path="/auth/action" element={<AuthAction />} />
          <Route path="/pending-approval" element={<Navigate to="/pending" replace />} />

          <Route element={<AdminRoute />}>
            {/* Persistent shell: `.inventory-page` wrapper + AdminSidebar mount
                once and stay put; pages swap through the shell's <Outlet/>, so
                the sidebar never resets on navigation. */}
            <Route element={<AdminShell />}>
              <Route path="/admin" element={<AdminDashboard />} />
              <Route path="/admin/inventory" element={<Inventory />} />
              <Route path="/admin/add-stock" element={<AddStock />} />
              <Route path="/admin/add-vaccine" element={<AddVaccine />} />
              <Route path="/admin/allocation" element={<AdminAllocation />} />
              <Route path="/admin/order-history" element={<AdminOrderHistory />} />
              <Route path="/admin/deliveries" element={<Deliveries />} />
              <Route path="/admin/live-tracking" element={<AdminLiveTracking />} />
              <Route path="/admin/delivery-calendar" element={<AdminDeliveryCalendar />} />
              <Route path="/admin/riders" element={<Riders />} />
              <Route path="/admin/alerts" element={<Alerts />} />
              <Route path="/admin/analytics" element={<Analytics />} />
              <Route path="/admin/ai-inventory-analytics" element={<AiInventoryAnalytics />} />
              <Route path="/admin/settings" element={<Settings />} />
              <Route path="/admin/clinics" element={<Clinics />} />
              <Route path="/admin/invoices" element={<Invoices />} />
              <Route path="/admin/audit-trail" element={<AuditTrail />} />
              <Route path="/admin/invoices/:orderId" element={<InvoiceEditor />} />
              {/* The old standalone Register Clinic page saved nothing and then
                  showed a "registered" success page. Clinics are registered in
                  the Clinics page's Register dialog; both old paths go there. */}
              <Route path="/admin/register-clinic" element={<Navigate to="/admin/clinics" replace />} />
              <Route path="/admin/clinic-success" element={<Navigate to="/admin/clinics" replace />} />
            </Route>
          </Route>

          <Route path="/inventory" element={<Navigate to="/admin/inventory" replace />} />
          <Route path="/add-stock" element={<Navigate to="/admin/add-stock" replace />} />
          <Route path="/add-vaccine" element={<Navigate to="/admin/add-vaccine" replace />} />
          <Route path="/deliveries" element={<Navigate to="/admin/deliveries" replace />} />
          <Route path="/riders" element={<Navigate to="/admin/riders" replace />} />
          <Route path="/alerts" element={<Navigate to="/admin/alerts" replace />} />
          <Route path="/analytics" element={<Navigate to="/admin/analytics" replace />} />
          <Route path="/settings" element={<Navigate to="/admin/settings" replace />} />
          <Route path="/clinics" element={<Navigate to="/admin/clinics" replace />} />
          <Route path="/register-clinic" element={<Navigate to="/admin/clinics" replace />} />
          <Route path="/clinic-success" element={<Navigate to="/admin/clinics" replace />} />

          <Route element={<SalesRepRoute />}>
            {/* Persistent shell: the sidebar + topbar mount once and stay put;
                pages swap through the shell's <Outlet/> so the sidebar never
                resets on navigation. */}
            <Route element={<SalesRepShell />}>
              <Route path="/sales-rep" element={<SalesRepDashboard />} />
              <Route path="/sales-rep/inventory" element={<SalesRepInventory />} />
              <Route path="/sales-rep/request-order" element={<SalesRepRequestOrder />} />
              <Route path="/sales-rep/place-order" element={<SalesRepPlaceOrder />} />
              <Route path="/sales-rep/order-confirmation" element={<SalesRepOrderConfirmation />} />
              <Route path="/sales-rep/order-tracking" element={<SalesRepOrderTracking />} />
              <Route path="/sales-rep/live-monitoring" element={<SalesRepLiveMonitoring />} />
              <Route path="/sales-rep/order-history" element={<SalesRepOrderHistory />} />
              <Route path="/sales-rep/alerts" element={<SalesRepAlerts />} />
              <Route path="/sales-rep/settings" element={<SalesRepSettings />} />
            </Route>
          </Route>

          <Route element={<DispatcherRoute />}>
            {/* Persistent shell (sidebar + topbar mount once; pages swap via
                the shell's <Outlet/>), so the rail never resets on navigation. */}
            <Route element={<DispatcherLayout />}>
              <Route path="/dispatcher" element={<DispatcherDashboard />} />
              <Route path="/dispatcher/schedule" element={<DispatcherSchedule />} />
              <Route path="/dispatcher/assign-rider" element={<DispatcherAssignRider />} />
              <Route path="/dispatcher/shipments" element={<DispatcherShipments />} />
              <Route path="/dispatcher/cargo-loading" element={<DispatcherCargoLoading />} />
              <Route path="/dispatcher/geofence" element={<DispatcherGeofence />} />
              <Route path="/dispatcher/live-tracking" element={<DispatcherLiveTracking />} />
              <Route path="/dispatcher/settings" element={<DispatcherSettings />} />
            </Route>
          </Route>

          {/* Meridian design-system preview — isolated, no Firestore. */}
          <Route path="/style-guide" element={<StyleGuide />} />

          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

export default App;
