/** Connection and account management, surfaced as a settings sheet. */

import { api } from './api.js';
import { checkEmail, checkHost } from './checks.js';
import { showFormSheet } from './components/form-sheet.js';
import { showSheet } from './components/sheet.js';
import { attempt, toast } from './components/toast.js';
import { openProfileManager } from './profiles.js';
import { isKidProfile, refreshPlayers, refreshSources, refreshStatus, state } from './store.js';

const MODE_LABEL = {
  device: 'Connected to a HEOS device',
  mock: 'Running the built-in simulator',
  disconnected: 'Not connected',
};

export function openSystemSheet() {
  const { status } = state;
  const items = [];

  items.push({
    label: status.account ? `Signed in as ${status.account}` : 'Sign in to HEOS Account',
    icon: 'user',
    onSelect: () => (status.account ? confirmSignOut() : promptSignIn()),
  });

  items.push({
    label: 'Search for HEOS devices',
    icon: 'wifi',
    onSelect: async () => {
      toast('Searching the network…');
      const result = await attempt(() => api.discover());
      if (result) openDevicePicker(result.devices);
    },
  });

  items.push({
    label: 'Connect to a device by address',
    icon: 'link',
    onSelect: () => promptForHost(),
  });

  if (!isKidProfile()) {
    items.push({ label: 'Profiles', icon: 'group', onSelect: () => openProfileManager() });
  }

  items.push('divider');
  items.push({
    label: 'Refresh music sources',
    icon: 'refresh',
    onSelect: () => attempt(() => refreshSources(true), { success: 'Sources refreshed' }),
  });

  showSheet({
    title: status.deviceName ?? status.host ?? 'HEOS',
    subtitle: `${MODE_LABEL[status.mode] ?? status.mode}${status.host ? ` · ${status.host}` : ''}`,
    image: undefined,
    note: status.error ?? undefined,
    items,
  });
}

export function openDevicePicker(devices = state.status.discovered ?? []) {
  const items = devices.length
    ? devices.map((device) => ({
        label: device.name ?? device.host,
        icon: 'speaker',
        active: device.host === state.status.host,
        onSelect: () => connect(device.host),
      }))
    : [{ label: 'No devices answered', icon: 'info' }];

  showSheet({
    title: 'HEOS devices',
    subtitle: `${devices.length} found on this network`,
    items,
  });
}

export async function connect(host, port) {
  const result = await attempt(() => api.connect(host, port), { success: `Connected to ${host}` });
  if (result) {
    await refreshStatus();
    await refreshPlayers().catch(() => {});
    await refreshSources().catch(() => {});
  }
  return result;
}

export function promptForHost() {
  showFormSheet({
    title: 'Connect to a device',
    subtitle: 'Any HEOS speaker on the network will do',
    fields: [{ name: 'host', label: 'Device address', placeholder: '192.168.1.50', check: checkHost }],
    actions: [{ label: 'Connect', icon: 'link', submit: ({ host }) => connect(host) }],
  });
}

function promptSignIn() {
  showFormSheet({
    title: 'HEOS Account',
    subtitle: 'Signing in unlocks your music services',
    fields: [
      { name: 'username', label: 'HEOS account email', type: 'email', autocomplete: 'username', check: checkEmail },
      {
        name: 'password',
        label: 'Password',
        type: 'password',
        autocomplete: 'current-password',
        check: (password) => (password ? null : 'Enter your password'),
      },
    ],
    actions: [
      {
        label: 'Sign in',
        icon: 'user',
        submit: async ({ username, password }) => {
          const result = await attempt(() => api.signIn(username, password), { success: 'Signed in' });
          if (result) {
            await refreshStatus();
            await refreshSources(true).catch(() => {});
          }
          return result;
        },
      },
    ],
  });
}

function confirmSignOut() {
  showSheet({
    title: 'Sign out',
    subtitle: state.status.account ?? '',
    items: [
      {
        label: 'Sign out of HEOS Account',
        icon: 'user',
        danger: true,
        onSelect: async () => {
          await attempt(() => api.signOut(), { success: 'Signed out' });
          await refreshStatus();
          await refreshSources(true).catch(() => {});
        },
      },
    ],
  });
}
