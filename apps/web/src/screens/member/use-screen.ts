import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import {
  useExplain,
  useMember,
  useMemberReview,
  useSendMemberCard,
  useSendMemberToAgent,
  useSplitIdentity,
  useTagMember,
  useUnmerge,
} from '../../api/queries.js';
import { useToast } from '../../ui/Toast.js';
import type { Confirmation } from './confirmation.js';
import type { Tab } from './tabs.js';

export function useMemberScreen() {
  const { id } = useParams({ from: '/members/$id' });
  const search = useSearch({ from: '/members/$id' });
  const navigate = useNavigate();
  const tab: Tab = search.tab ?? 'overview';

  const member = useMember(id, [
    'profile',
    'urls',
    'emails_masked',
    'provenance',
    'custom',
    'enrichment',
    'gamification',
    'quizResults',
  ]);
  const explain = useExplain(id);
  const review = useMemberReview(id);
  const toast = useToast();
  const unmerge = useUnmerge();
  const split = useSplitIdentity();
  const tagging = useTagMember();
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [addingTag, setAddingTag] = useState(false);
  const [sending, setSending] = useState(false);
  const [merging, setMerging] = useState(false);
  const sendCard = useSendMemberCard();
  const sendToAgent = useSendMemberToAgent();
  return {
    id,
    search,
    navigate,
    tab,
    member,
    explain,
    review,
    toast,
    unmerge,
    split,
    tagging,
    confirm,
    setConfirm,
    addingTag,
    setAddingTag,
    sending,
    setSending,
    merging,
    setMerging,
    sendCard,
    sendToAgent,
  };
}
