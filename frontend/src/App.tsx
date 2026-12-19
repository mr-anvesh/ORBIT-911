import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AdminDashboardPage } from './features/admin/AdminDashboardPage';
import { AdminLoginPage } from './features/admin/AdminLoginPage';
import { CallerPage } from './features/caller/CallerPage';
import { ResponderPage } from './features/responder/ResponderPage';
import { TrackingPage } from './features/tracking/TrackingPage';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<CallerPage />} />
        <Route path="/admin" element={<AdminDashboardPage />} />
        <Route path="/admin/login" element={<AdminLoginPage />} />
        <Route path="/responder" element={<ResponderPage />} />
        <Route path="/track/:ticketId" element={<TrackingPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
