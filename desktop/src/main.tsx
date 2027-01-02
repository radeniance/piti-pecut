import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { ControlCenterApp } from './ControlCenterApp';
import { OverlayApp } from './OverlayApp';
import { StopBarApp } from './StopBarApp';

const winParam = new URLSearchParams(window.location.search).get('window');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {winParam === 'control' ? (
      <ControlCenterApp />
    ) : winParam === 'stopbar' ? (
      <StopBarApp />
    ) : (
      <OverlayApp />
    )}
  </StrictMode>,
);
