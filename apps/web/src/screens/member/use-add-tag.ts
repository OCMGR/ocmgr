import { useState } from 'react';

export function useAddTag() {
  const [tag, setTag] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  return { tag, setTag, failure, setFailure };
}
