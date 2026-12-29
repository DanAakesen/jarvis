import type { ComponentType } from 'react';
import { FactoryArea } from './factory/FactoryArea';
import { UsagePage } from './usage/UsagePage';
import { NotesArea } from './notes/NotesArea';
import { StatusPage } from './status/StatusPage';
import { HealthHome } from './health/HealthHome';
import { ProactiveArea } from './ProactiveArea';

export interface AreaProps {
  backendUrl: string | null;
  getAccessToken: () => Promise<string>;
  signIn?: () => Promise<void>;
  /** The account this render belongs to, for what must not follow a change of account. */
  accountKey?: string | undefined;
  /** A token that is refused once the account differs from `accountKey`. */
  accountToken?: (() => Promise<string>) | undefined;
}

export interface Area {
  id: string;
  label: string;
  /** Top-level path segment; the area's component renders its own nested routes. */
  path: string;
  navigation: readonly { label: string; path: string }[];
  /** The area lists its own pages in the navigation panel, published at run time through `AreaSectionsContext`. */
  sections?: true;
  Component: ComponentType<AreaProps>;
}

/** Phase 1 has one area. A later area adds its folder and one entry here; the shell is unchanged. */
export const areas: readonly Area[] = [
  {
    id: 'factory',
    label: 'Software Factory',
    path: 'factory',
    navigation: [
      { label: 'Kanban', path: '/factory/kanban' },
    ],
    Component: FactoryArea,
  },
  { id: 'notes', label: 'Notes', path: 'notes', navigation: [{ label: 'Notes', path: '/notes' }], Component: NotesArea },
  { id: 'usage', label: 'Usage', path: 'usage', navigation: [{ label: 'Usage', path: '/usage' }], Component: UsagePage },
  { id: 'status', label: 'Status', path: 'status', navigation: [{ label: 'Status', path: '/status' }], Component: StatusPage },
];

const withHealth: readonly Area[] = [
  { id: 'health', label: 'Health', path: 'health', navigation: [{ label: 'Health', path: '/health' }], sections: true, Component: HealthHome },
  ...areas,
];

const proactiveArea: Area = {
  id: 'proactive',
  label: 'Proactive',
  path: 'proactive',
  navigation: [{ label: 'Proactive', path: '/proactive' }],
  Component: ProactiveArea,
};

/** Trusted inactive-source composition; never enabled by a URL or a second login. */
export function appAreas(healthEnabled = false, proactiveEnabled = false): readonly Area[] {
  const base = healthEnabled ? withHealth : areas;
  return proactiveEnabled ? [base[0]!, proactiveArea, ...base.slice(1)] : base;
}
