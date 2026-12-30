import type { KeyboardEvent } from 'react';

export function isEnter(event: KeyboardEvent) {
  return event.key === 'Enter' && !event.nativeEvent.isComposing;
}
