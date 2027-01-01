import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { ControlCenterApp } from './ControlCenterApp';
import { OverlayApp } from './OverlayApp';

const isControlWindow = new URLSearchParams(window.location.search).get('window') === 'control';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isControlWindow ? <ControlCenterApp /> : <OverlayApp />}
  </StrictMode>,
);
