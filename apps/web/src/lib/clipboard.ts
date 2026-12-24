import { useToast } from '../ui/Toast.js';

export function useCopyText() {
  const toast = useToast();
  return async (value: string, fallback: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ message: 'Copied.' });
      return true;
    } catch {
      toast({ message: fallback, tone: 'error' });
      return false;
    }
  };
}
