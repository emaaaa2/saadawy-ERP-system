import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, readPrefs } from './App';
import { initI18n } from './i18n';
import './styles.css';

const prefs = readPrefs();
document.documentElement.classList.toggle('dark', prefs.theme === 'dark');
initI18n(prefs.locale);

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: true } },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
