// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { useAuthStore, useReportingContextStore } from '@/lib/store';
import {
  can,
  type AuthUser,
  type UserRole,
  type CompanyTreeDTO,
  type SubsidiaryDTO,
  type LocationClosure,
  type LocationDTO,
} from '@/lib/types';
import { MESSAGES } from '@/messages';
import { companyChart } from '@/lib/company-tree-view';
import { LocationsPanel } from '@/components/subsidiaries/locations-panel';
import { TreeNodePanel } from '@/components/company-tree/tree-node-panel';
import { NodeDeletionMenu } from './deletion-dialog';

vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: {
    previewLocationDeletion: vi.fn(async () => ({ decision: { allowed: true } })),
    listLocations: vi.fn(),
    getSubsidiary: vi.fn(),
    reopenLocation: vi.fn(),
  },
}));
const closure: LocationClosure = {
  state: 'closed',
  lastOperatingMonth: '2025-02',
  retiredAt: '2025-02-28',
  retiredBy: null,
  actions: ['reopen'],
};
const site = {
  id: 'site',
  subsidiaryId: 'parent',
  createdAt: '2025-01-01',
  retiredAt: closure.retiredAt,
  closure,
} as LocationDTO;
function user(role: UserRole, id = 'one', key = 'A') {
  return {
    role,
    id,
    organisationId: 'org',
    selectedMembership: key,
    memberships: [{ key, kind: 'company', subsidiaryId: key, role }],
  } as AuthUser;
}
async function renderHost(
  role: UserRole,
  content: ReactNode,
  assertions: (host: HTMLElement) => Promise<void>,
) {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    useAuthStore.setState({ user: user(role), loaded: true });
    useReportingContextStore.getState().selectMembership('one', 'A', 'org');
    await act(async () =>
      root.render(
        <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
          {content}
        </IntlProvider>,
      ),
    );
    await assertions(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}
async function withMenu(
  role: UserRole,
  actions: LocationClosure | undefined,
  assertions: () => Promise<void>,
) {
  await renderHost(
    role,
    <NodeDeletionMenu
      name="West"
      subsidiaryId="parent"
      locationId="site"
      closure={actions}
      onDeleted={vi.fn()}
    />,
    async (host) => {
      const triggers = host.querySelectorAll('[aria-haspopup=menu]');
      expect(triggers).toHaveLength(can(role, 'organisation_node.delete') || actions?.actions.length ? 1 : 0);
      expect(api.previewLocationDeletion).not.toHaveBeenCalled();
      await act(async () => {
        triggers[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await assertions();
    },
  );
}

it.each([
  { role: 'super_admin', actions: undefined, labels: ['Delete'] },
  { role: 'masterkey', actions: undefined, labels: ['Delete'] },
  { role: 'masterkey', actions: closure, labels: ['Reopen', 'Delete'] },
  // Isolate the UI gates with a synthetic action; the server controls the actual grants.
  { role: 'standard_user', actions: closure, labels: ['Reopen'] },
  { role: 'auditor', actions: { ...closure, actions: [] }, labels: [] },
] satisfies { role: UserRole; actions?: LocationClosure; labels: string[] }[])(
  'shows only supplied actions for $role ($labels)',
  async ({ role, actions, labels }) => {
    await withMenu(role, actions, async () => {
      expect(Array.from(document.querySelectorAll('[role=menuitem]'), (el) => el.textContent)).toEqual(
        labels,
      );
      expect(api.previewLocationDeletion).toHaveBeenCalledTimes(
        can(role, 'organisation_node.delete') ? 1 : 0,
      );
    });
  },
);
it.each(['user', 'membership', 'viewedId'])(
  'drops reopen consent and late site reads on a change of %s',
  async (change) => {
    for (const duringRead of [true, false]) {
      await withMenu('masterkey', closure, async () => {
        let resolve!: (sites: LocationDTO[]) => void;
        vi.mocked(api.listLocations).mockImplementationOnce(
          () =>
            new Promise((done) => {
              resolve = done;
            }),
        );
        await act(async () => document.querySelector<HTMLElement>('[role=menuitem]')!.click());
        expect(api.listLocations).toHaveBeenCalledWith('parent', { includeRetired: true });
        if (!duringRead) {
          await act(async () => resolve([site]));
          expect(document.querySelector('[role=dialog]')).not.toBeNull();
        }
        await act(async () => {
          if (change === 'membership')
            useReportingContextStore.getState().selectMembership('one', 'B', 'org');
          else
            useAuthStore.setState({
              user: change === 'user' ? user('masterkey', 'two') : user('masterkey', 'one', 'B'),
            });
        });
        if (duringRead) await act(async () => resolve([site]));
        expect(document.querySelector('[role=dialog]')).toBeNull();
        expect(api.reopenLocation).not.toHaveBeenCalled();
      });
    }
  },
);

it.each(['standalone', 'people'] as const)(
  'keeps lifecycle actions off in the %s host despite returned grants',
  async (hostKind) => {
    const company = { id: 'parent', legalName: 'North', nodeType: 'company' } as SubsidiaryDTO;
    const grants: LocationClosure[] = [
      { state: 'open', lastOperatingMonth: null, retiredAt: null, retiredBy: null, actions: ['close'] },
      {
        state: 'confirmation_required',
        lastOperatingMonth: null,
        retiredAt: closure.retiredAt,
        retiredBy: null,
        actions: ['confirm', 'reopen'],
      },
      closure,
    ];
    const sites = grants.map((grant, i) => ({
      ...site,
      id: 'site-' + i,
      name: 'West ' + i,
      retiredAt: grant.retiredAt,
      closure: grant,
    }));
    const tree: CompanyTreeDTO = {
      organisationId: 'org',
      chartRootIds: ['parent'],
      people: [],
      nodes: [
        {
          id: 'parent',
          kind: 'company',
          nodeType: 'company',
          name: 'North',
          parentId: null,
          active: true,
          holdsRecords: false,
          actions: ['add_location'],
        },
        ...sites.map((item) => ({
          id: item.id,
          kind: 'location' as const,
          nodeType: null,
          name: item.name,
          parentId: 'parent',
          active: !item.retiredAt,
          holdsRecords: false,
          actions: [],
          closure: item.closure,
        })),
      ],
    };
    const content =
      hostKind === 'standalone' ? (
        <LocationsPanel subsidiary={company} locations={sites} canManage onChanged={vi.fn()} />
      ) : (
        <TreeNodePanel
          tree={tree}
          node={tree.nodes[0]}
          chart={companyChart(tree)}
          variant="people"
          readOnly={false}
          onSelect={vi.fn()}
          onAnswered={vi.fn()}
          onChanged={vi.fn()}
        />
      );
    await renderHost('masterkey', content, async (host) => {
      if (hostKind === 'people') {
        expect(host.querySelectorAll('[data-testid^=panel-node-]')).toHaveLength(3);
        expect(host.querySelector('[aria-haspopup=menu]')).toBeNull();
        vi.mocked(api.getSubsidiary).mockResolvedValueOnce(company);
        vi.mocked(api.listLocations).mockResolvedValueOnce(sites);
        await act(async () =>
          host.querySelector<HTMLElement>('[data-testid=tree-action-add_location]')!.click(),
        );
        expect(api.listLocations).toHaveBeenCalledWith('parent', { includeRetired: true });
      }
      const triggers = document.querySelectorAll<HTMLElement>(
        '[data-testid=location-row] [aria-haspopup=menu]',
      );
      expect(triggers).toHaveLength(3);
      for (const trigger of triggers) {
        await act(async () => {
          trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(Array.from(document.querySelectorAll('[role=menuitem]'), (el) => el.textContent)).toEqual([
          'Delete',
        ]);
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(document.querySelector('[role=menu]')).toBeNull();
      }
      expect(api.previewLocationDeletion).toHaveBeenCalledTimes(3);
    });
  },
);
