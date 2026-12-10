/** Who is listening: the profile picker and the grown-up's profile management. */

import { api } from './api.js';
import { h } from './dom.js';
import { showSheet } from './components/sheet.js';
import { attempt } from './components/toast.js';
import { isKidProfile, loadProfiles, setProfile, state } from './store.js';

const KIND_LABEL = { adult: 'Adult', kid: 'Kid' };

const inputStyle = {
  width: '100%',
  padding: '11px 12px',
  borderRadius: '10px',
  background: 'var(--bg-raised)',
  border: '1px solid var(--line)',
  outline: 'none',
};

/** Choose who is listening. Kids can switch, but only grown-ups see "Manage profiles". */
export function openProfilePicker() {
  const items = [
    { label: 'No profile', icon: 'user', active: !state.profileId, onSelect: () => setProfile(null) },
    ...state.profiles.map((profile) => ({
      label: profile.name,
      icon: 'user',
      active: profile.id === state.profileId,
      onSelect: () => setProfile(profile.id),
    })),
  ];
  if (!isKidProfile()) {
    items.push('divider', { label: 'Manage profiles', icon: 'group', onSelect: () => openProfileManager() });
  }
  showSheet({ title: "Who's listening?", subtitle: 'Kid profiles only show music approved for kids', items });
}

export function openProfileManager() {
  showSheet({
    title: 'Profiles',
    subtitle: state.profiles.length ? `${state.profiles.length} on this system` : 'No profiles yet',
    items: [
      ...state.profiles.map((profile) => ({
        label: `${profile.name} · ${KIND_LABEL[profile.kind] ?? profile.kind}`,
        icon: 'user',
        onSelect: () => openProfileSheet(profile),
      })),
      ...(state.profiles.length ? ['divider'] : []),
      { label: 'Add a profile', icon: 'user', onSelect: () => promptAddProfile() },
    ],
  });
}

function openProfileSheet(profile) {
  const nextKind = profile.kind === 'kid' ? 'adult' : 'kid';
  showSheet({
    title: profile.name,
    subtitle: KIND_LABEL[profile.kind] ?? profile.kind,
    items: [
      { label: 'Rename', icon: 'text', onSelect: () => promptRename(profile) },
      {
        label: nextKind === 'kid' ? 'Make kid' : 'Make adult',
        icon: 'user',
        onSelect: async () => {
          await mutate(() => api.updateProfile(profile.id, { kind: nextKind }));
          openProfileManager();
        },
      },
      { label: 'Remove', icon: 'trash', danger: true, onSelect: () => confirmRemove(profile) },
    ],
  });
}

function nameInput(value = '') {
  return h('input', {
    type: 'text',
    placeholder: 'Name',
    maxLength: 40,
    value,
    'aria-label': 'Profile name',
    style: inputStyle,
  });
}

function promptAddProfile() {
  const input = nameInput();
  const add = (kind) => async () => {
    const name = input.value.trim();
    if (!name) return;
    await mutate(() => api.createProfile(name, kind), `Added ${name}`);
    openProfileManager();
  };
  const sheet = showSheet({
    title: 'Add a profile',
    subtitle: 'Kid profiles only see music approved for kids',
    items: [
      { label: 'Add as Adult', icon: 'user', onSelect: add('adult') },
      { label: 'Add as Kid', icon: 'user', onSelect: add('kid') },
    ],
  });
  sheet.querySelector('.sheet__grip').after(h('div', { style: { padding: '6px 18px 12px' } }, input));
  input.focus();
}

function promptRename(profile) {
  const input = nameInput(profile.name);
  const sheet = showSheet({
    title: 'Rename profile',
    subtitle: profile.name,
    items: [
      {
        label: 'Rename',
        icon: 'text',
        onSelect: async () => {
          const name = input.value.trim();
          if (name && name !== profile.name) await mutate(() => api.updateProfile(profile.id, { name }));
          openProfileManager();
        },
      },
    ],
  });
  sheet.querySelector('.sheet__grip').after(h('div', { style: { padding: '6px 18px 12px' } }, input));
  input.focus();
  input.select();
}

function confirmRemove(profile) {
  showSheet({
    title: `Remove ${profile.name}?`,
    subtitle: 'This profile and its settings are deleted',
    items: [
      {
        label: `Remove ${profile.name}`,
        icon: 'trash',
        danger: true,
        onSelect: async () => {
          const removed = await mutate(() => api.deleteProfile(profile.id), `Removed ${profile.name}`);
          if (removed && state.profileId === profile.id) setProfile(null);
          openProfileManager();
        },
      },
    ],
  });
}

/** Run a profile change, show any error (such as the server's 403) as a toast, and refresh the list. */
async function mutate(action, success) {
  const result = await attempt(action, { success });
  await loadProfiles();
  return result;
}
