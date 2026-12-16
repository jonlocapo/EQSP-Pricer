/// <reference types="vite/client" />
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { setPricerClient } from './worker/client';
import { WorkerPricerClient } from './worker/realClient';
import { enableSnapshot } from './services/snapshot';
import './styles/theme.css';
import './styles/app.css';

setPricerClient(new WorkerPricerClient());
// The daily market-data snapshot sits next to the app (see services/snapshot).
enableSnapshot(`${import.meta.env.BASE_URL}snapshot/`);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
