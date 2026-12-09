import enUsers from '../apps/web/messages/en/users.json';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { CompanyTreeDTO, CompanyTreeNodeDTO, SubsidiaryDTO } from '@tonyai/shared-types';
import enSubsidiaries from '../apps/web/messages/en/subsidiaries.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  ENTRY_EMAIL,
  SUB,
  bearer,
  cleanupE2ESubsidiaries,
  deleteCompanyWithFacilities,
  getAccessToken,
  login,
} from './helpers';

/**
 * The company tree on Companies (phase3-round2 PR2, tasks 3.3 and 3.4; spec
 * `organisation-hierarchy`; item 26): the tree is the screen's first view for
 * a masterkey, an auditor and a super_admin, and its side panel offers exactly
 * a node's actions.
 *  - A masterkey moves a record-free company under another company after ONE
 *    confirmation that names the new parent and the locations moving with it,
 *    and retires a company (nothing deleted; it leaves future entry). A
 *    company that holds records is not moved, in the dialog or at the API.
 *  - An auditor reads the tree and changes nothing.
 *  - A super_admin adds a child company below its own company only: no
 *    action elsewhere, no move or retire, and the API refuses the rest.
 *
 * Every company is created here under the `E2E Test Co` sentinel and removed
 * in `finally` (and by `cleanupE2ESubsidiaries`); no record is written.
 */

const run = Date.now().toString(36);

async function api<T>(request: APIRequestContext, token: string, method: 'get' | 'post' | 'delete', path: string, data?: unknown, membership?: string | null) {
  const res = await request[method](`${API_BASE}${path}`, { headers: bearer(token, membership), ...(data === undefined ? {} : { data }) });
  const text = await res.text();
  return { status: res.status(), json: (text ? JSON.parse(text) : null) as T };
}

async function rootOf(request: APIRequestContext, token: string): Promise<SubsidiaryDTO> {
  const list = (await api<SubsidiaryDTO[]>(request, token, 'get', '/subsidiaries')).json;
  const root = list.find((s) => s.nodeType === 'holding');
  expect(root, 'the seed organisation has its root').toBeTruthy();
  return root!;
}

async function company(request: APIRequestContext, token: string, body: Record<string, unknown>): Promise<SubsidiaryDTO> {
  const res = await api<SubsidiaryDTO>(request, token, 'post', '/subsidiaries', {
    geographyCode: 'TR', sector: 'E2E', tradingName: body.legalName, ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

async function treeNode(request: APIRequestContext, token: string, id: string, membership?: string | null): Promise<CompanyTreeNodeDTO | undefined> {
  const tree = await api<CompanyTreeDTO>(request, token, 'get', '/company-tree', undefined, membership);
  expect(tree.status).toBe(200);
  return tree.json.nodes.find((n) => n.id === id);
}

/** Selects a node of the tree and answers its side panel. */
async function select(page: Page, id: string) {
  await page.getByTestId(`tree-node-${id}`).click();
  const panel = page.getByTestId('tree-panel');
  await expect(panel).toBeVisible();
  return panel;
}

function fill(template: string, values: Record<string, string | number>): string {
  return Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), template);
}

test('a masterkey moves a record-free company under another after one confirmation naming the parent and its locations, and retires a company', async ({ page, request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const root = await rootOf(request, token);
  const made: string[] = [];
  try {
    const branch = await company(request, token, { legalName: `E2E Test Co Tree Branch ${run}`, nodeType: 'sub_holding', parentId: root.id });
    made.push(branch.id);
    const mover = await company(request, token, {
      legalName: `E2E Test Co Tree Mover ${run}`, nodeType: 'company', parentId: root.id,
      locations: [{ name: `E2E Tree Mover Site ${run}`, geographyCode: 'TR', locationType: 'office' }],
    });
    made.push(mover.id);
    const retiring = await company(request, token, { legalName: `E2E Test Co Tree Retire ${run}`, nodeType: 'company', parentId: root.id });
    made.push(retiring.id);

    await login(page, ADMIN_EMAIL);
    // Companies opens on the tree, the List view one click away.
    await page.goto('/subsidiaries');
    await expect(page.getByTestId('company-tree')).toBeVisible();
    await expect(page.getByTestId('company-tree-read-only')).toHaveCount(0);
    await expect(page.getByTestId('companies-view-tree')).toHaveAttribute('aria-pressed', 'true');

    const organisationTree = (await api<CompanyTreeDTO>(request, token, 'get', '/company-tree')).json;
    const organisationPanel = await select(page, organisationTree.organisationId);
    const organisationPerson = organisationTree.people.find(person => person.subsidiaryId === null);
    expect(organisationPerson).toBeTruthy();
    await expect(organisationPanel.getByTestId('tree-node-people')).toContainText(organisationPerson!.email);
    await expect(organisationPanel.getByTestId('tree-action-manage_people')).toHaveAttribute('href', '/users?view=tree');

    // A company that holds records says so before anything is sent.
    let panel = await select(page, SUB.energy);
    await panel.getByTestId('tree-action-move').click();
    await expect(page.getByTestId('tree-move-holds-records')).toHaveText(enSubsidiaries.companyTree.move.holdsRecords);
    await page.getByTestId('tree-move-dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('tree-move-dialog')).toHaveCount(0);

    // The move: one confirmation, naming the new parent and the one location moving with it.
    panel = await select(page, mover.id);
    await expect(panel.getByTestId('tree-panel-name')).toHaveText(mover.legalName);
    await expect(panel).toContainText(fill(enSubsidiaries.companyTree.under, { parent: root.tradingName || root.legalName }));
    await panel.getByTestId('tree-action-move').click();
    const dialog = page.getByTestId('tree-move-dialog');
    await expect(dialog).toContainText(fill(enSubsidiaries.companyTree.move.title, { name: mover.legalName }));
    await expect(dialog.getByTestId('tree-move-submit')).toBeDisabled();
    await expect(dialog.getByTestId('tree-move-confirmation')).toHaveCount(0);
    await dialog.getByTestId('tree-move-parent').click();
    // Never itself, nor where it already sits.
    await expect(page.getByRole('option', { name: mover.legalName, exact: true })).toHaveCount(0);
    await page.getByRole('option', { name: branch.legalName, exact: true }).click();
    await expect(dialog.getByTestId('tree-move-confirmation')).toHaveText(
      fill(enSubsidiaries.companyTree.move.confirm, { name: mover.legalName, parent: branch.legalName, count: 1 }),
    );
    await expect(dialog.getByTestId('tree-move-holds-records')).toHaveCount(0);
    // A stale candidate may have acquired records or changed parent while the dialog was open.
    for (const code of ['tree_cycle', 'node_move_blocked']) {
      await page.route('**/api/v1/company-tree/move', route => route.fulfill({ status: 409, json: { code } }), { times: 1 });
      const rejected = page.waitForResponse(r => r.url().endsWith('/company-tree/move') && r.status() === 409);
      await dialog.getByTestId('tree-move-submit').click();
      await rejected;
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId('tree-panel')).toContainText(fill(enSubsidiaries.companyTree.under, { parent: root.tradingName || root.legalName }));
    }
    await dialog.getByTestId('tree-move-submit').click();
    await expect(page.getByText(fill(enSubsidiaries.companyTree.move.moved, { name: mover.legalName, parent: branch.legalName }))).toBeVisible();
    await expect(dialog).toHaveCount(0);
    // The tree answers the move: the company now sits under the branch, its ID and location kept.
    await expect(page.getByTestId('tree-panel')).toContainText(fill(enSubsidiaries.companyTree.under, { parent: branch.legalName }));
    const moved = (await api<SubsidiaryDTO>(request, token, 'get', `/subsidiaries/${mover.id}`)).json;
    expect(moved.parentId).toBe(branch.id);
    const sites = (await api<{ id: string; subsidiaryId: string }[]>(request, token, 'get', `/locations?subsidiaryId=${mover.id}`)).json;
    expect(sites).toHaveLength(1);
    expect((await treeNode(request, token, sites[0].id))?.parentId).toBe(mover.id);

    // Direct locations retain their separate operations and canonical parent after the move.
    await page.getByTestId('panel-node-' + sites[0].id).click();
    await page.getByTestId('tree-action-rename').click();
    const newSiteName = 'E2E Renamed Site ' + run;
    await page.locator('#tree-rename-name').fill(newSiteName);
    await page.getByRole('button', { name: enSubsidiaries.companyTree.rename.submit }).click();
    await expect(page.getByTestId('tree-panel-name')).toHaveText(newSiteName);
    const ownerPanel = await select(page, mover.id);
    await expect(ownerPanel.getByTestId('panel-node-' + sites[0].id)).toHaveText(newSiteName);
    await expect(ownerPanel.getByTestId('tree-action-manage_people')).toHaveAttribute('href', '/users?view=tree&node=' + mover.id);
    await ownerPanel.getByTestId('tree-action-add_location').click();
    await expect(page.getByTestId('tree-locations-dialog')).toContainText(newSiteName);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tree-locations-dialog')).toHaveCount(0);

    // A company that holds records is refused at the API too, and stays where it was.
    const energyBefore = (await api<SubsidiaryDTO>(request, token, 'get', `/subsidiaries/${SUB.energy}`)).json.parentId;
    const blocked = await api<{ code: string }>(request, token, 'post', '/company-tree/move', {
      target: { kind: 'company', id: SUB.energy }, newParentId: branch.id,
    });
    expect([blocked.status, blocked.json.code]).toEqual([409, 'node_move_blocked']);
    expect((await api<SubsidiaryDTO>(request, token, 'get', `/subsidiaries/${SUB.energy}`)).json.parentId).toBe(energyBefore);

    // Retire: one confirmation; the company stays, inactive, with no further action.
    panel = await select(page, retiring.id);
    await panel.getByTestId('tree-action-retire').click();
    const retire = page.getByTestId('tree-retire-dialog');
    await expect(retire).toContainText(fill(enSubsidiaries.companyTree.retire.title, { name: retiring.legalName }));
    await expect(retire).toContainText(enSubsidiaries.companyTree.retire.body);
    await retire.getByTestId('tree-retire-submit').click();
    await expect(page.getByText(fill(enSubsidiaries.companyTree.retire.done, { name: retiring.legalName }))).toBeVisible();
    await expect(page.getByTestId(`tree-node-${retiring.id}`).getByTestId('tree-node-inactive')).toHaveText(enSubsidiaries.companyTree.inactive);
    await expect(page.getByTestId('tree-panel-no-actions')).toBeVisible();
    const retired = await treeNode(request, token, retiring.id);
    expect(retired).toMatchObject({ active: false, actions: [] });
    // Nothing was deleted.
    expect((await api(request, token, 'get', `/subsidiaries/${retiring.id}`)).status).toBe(200);
  } finally {
    // Bottom-up through the API (a company with a child is not deleted), then
    // the owner's sweep for anything the API keeps (a retired company).
    for (const id of [...made].reverse()) await deleteCompanyWithFacilities(request, token, id);
    await cleanupE2ESubsidiaries(request);
  }
});

test('an auditor reads the tree and changes nothing; the API refuses its move and retirement', async ({ page, request }) => {
  await login(page, AUDITOR_EMAIL);
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('company-tree')).toBeVisible();
  await expect(page.getByTestId('company-tree-read-only')).toHaveText(enSubsidiaries.companyTree.readOnlyBadge);
  for (const id of [SUB.energy, SUB.trading]) {
    const panel = await select(page, id);
    await expect(panel.getByTestId('tree-panel-actions')).toHaveCount(0);
    await expect(panel.getByTestId('tree-panel-no-actions')).toHaveText(enSubsidiaries.companyTree.readOnly);
  }
  // Nor at the organisation's node, nor anywhere in the list it reads.
  const auditor = await getAccessToken(request, AUDITOR_EMAIL);
  const tree = await api<CompanyTreeDTO>(request, auditor, 'get', '/company-tree');
  expect(tree.status).toBe(200);
  expect(tree.json.nodes.length).toBeGreaterThan(1);
  expect(tree.json.nodes.filter((n) => n.actions.length > 0)).toEqual([]);
  expect(tree.json.people).toEqual([]);
  await expect(page.getByTestId('companies-add-organisation')).toHaveCount(0);
  await expect(page.getByRole('button', { name: enSubsidiaries.list.add })).toHaveCount(0);

  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const tradingParent = (await api<SubsidiaryDTO>(request, admin, 'get', `/subsidiaries/${SUB.trading}`)).json.parentId;
  // The seed keeps Trading inactive (its reporting status); the refusals change nothing.
  const before = await treeNode(request, admin, SUB.trading);
  const move = await api(request, auditor, 'post', '/company-tree/move', { target: { kind: 'company', id: SUB.trading }, newParentId: SUB.energy });
  expect(move.status).toBe(403);
  const retire = await api(request, auditor, 'post', '/company-tree/retire', { target: { kind: 'company', id: SUB.trading } });
  expect(retire.status).toBe(403);
  const after = await treeNode(request, admin, SUB.trading);
  expect(after).toEqual(before);
  expect((await api<SubsidiaryDTO>(request, admin, 'get', `/subsidiaries/${SUB.trading}`)).json.parentId).toBe(tradingParent);
});

test('a super admin may add a child company below its own company only, and moves or retires nothing', async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const root = await rootOf(request, admin);
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  let stray: string | null = null;
  try {
    // Under its role in TonyAI Energy.
    await login(page, APPROVER_EMAIL, { membership: SUB.energy });
    await page.goto('/subsidiaries');
    await expect(page.getByTestId('company-tree')).toBeVisible();
    await expect(page.getByTestId('company-tree-read-only')).toHaveCount(0);

    // Its company: "Add company" (and its locations, its people); no rename, move or retire.
    const own = await select(page, SUB.energy);
    await expect(own.getByTestId('tree-action-add_company')).toBeVisible();
    for (const action of ['rename', 'move', 'retire']) await expect(own.getByTestId(`tree-action-${action}`)).toHaveCount(0);
    // The root above it is context only: nothing to do there.
    await expect(page.getByTestId(`tree-node-${root.id}`)).toHaveCount(0);
    await expect(page.getByTestId('company-tree')).toContainText(root.tradingName || root.legalName);
    // TonyAI Trading is none of its companies: not in its tree at all.
    await expect(page.getByTestId(`tree-node-${SUB.trading}`)).toHaveCount(0);

    // "Add company" at its company opens the create form under it, and offers no parent outside its scope.
    await (await select(page, SUB.energy)).getByTestId('tree-action-add_company').click();
    const form = page.getByRole('dialog');
    await expect(form.getByText(enSubsidiaries.create.title)).toBeVisible();
    const parent = form.getByRole('combobox', { name: enSubsidiaries.form.parent });
    await expect(parent).toContainText('TonyAI Energy');
    await parent.click();
    await expect(page.getByRole('option', { name: /TonyAI Trading/ })).toHaveCount(0);
    await expect(page.getByRole('option', { name: root.legalName, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    // Nothing is created: the form is closed again.
    if (await form.isVisible()) await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(form).toHaveCount(0);

    // The API agrees: the tree it answers offers add_company at its company and nowhere else.
    const tree = await api<CompanyTreeDTO>(request, approver, 'get', '/company-tree', undefined, SUB.energy);
    expect(tree.status).toBe(200);
    const adding = tree.json.nodes.filter((n) => n.actions.includes('add_company')).map((n) => n.id);
    expect(adding).toContain(SUB.energy);
    expect(adding).not.toContain(root.id);
    expect(adding).not.toContain(tree.json.organisationId);
    expect(tree.json.nodes.some((n) => n.actions.includes('move') || n.actions.includes('retire') || n.actions.includes('rename'))).toBe(false);
    expect(tree.json.nodes.map((n) => n.id)).not.toContain(SUB.trading);

    // A child under a company outside its scope is refused, and none is made.
    const refused = await api<{ id?: string }>(request, approver, 'post', '/subsidiaries', {
      legalName: `E2E Test Co SA Refused ${run}`, tradingName: `E2E SA Refused ${run}`, sector: 'E2E', geographyCode: 'TR', parentId: SUB.trading,
    }, SUB.energy);
    if (refused.status === 201) stray = refused.json.id ?? null;
    expect([403, 404]).toContain(refused.status);
    // Restructuring is the masterkey's alone.
    const move = await api(request, approver, 'post', '/company-tree/move', { target: { kind: 'company', id: SUB.childCompany }, newParentId: SUB.energy }, SUB.energy);
    expect(move.status).toBe(403);
    const retire = await api(request, approver, 'post', '/company-tree/retire', { target: { kind: 'company', id: SUB.childCompany } }, SUB.energy);
    expect(retire.status).toBe(403);
    expect(await treeNode(request, admin, SUB.childCompany)).toMatchObject({ active: true, parentId: SUB.energy });
  } finally {
    if (stray) await deleteCompanyWithFacilities(request, admin, stray);
  }
});

test('both trees show each visible company’s locations before its children in TR and EN', async ({ page, request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const root = await rootOf(request, token);
  const created: string[] = [];
  try {
    let parent = root.id;
    for (const [index, nodeType] of ['sub_holding', 'company', 'child_company'].entries()) {
      const legalName = `E2E Test Co Location Order ${run}-${index}`;
      const result = await company(request, token, {
        legalName, nodeType, parentId: parent,
        locations: [{ name: `${legalName} Office`, geographyCode: 'TR', locationType: 'office' }],
      });
      created.push(result.id);
      parent = result.id;
    }
    const tree = (await api<CompanyTreeDTO>(request, token, 'get', '/company-tree')).json;
    await login(page, ADMIN_EMAIL);
    for (const language of ['en', 'tr']) {
      if (language === 'tr') await page.getByRole('button', { name: 'Turkish' }).click();
      for (const path of ['/subsidiaries', '/users?view=tree']) {
        await page.goto(path);
        const view = page.getByTestId('company-tree');
        await expect(view.getByTestId(`tree-node-${created[2]}`)).toBeVisible();
        for (const [i, id] of created.slice(0, 2).entries()) {
          const site = tree.nodes.find(n => n.parentId === id && n.kind === 'location')!;
          await expect(view.getByTestId(`tree-node-${site.id}`)).toHaveCount(0);
          const panel = await select(page, id);
          const items = await panel.locator('[data-testid^="panel-node-"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-testid')));
          expect(items[0]).toBe(`panel-node-${site.id}`);
          expect(items).toContain(`panel-node-${created[i + 1]}`);
        }
      }
    }
    const scoped = await getAccessToken(request, APPROVER_EMAIL);
    const restricted = await api<CompanyTreeDTO>(request, scoped, 'get', '/company-tree', undefined, SUB.gas);
    expect(restricted.status).toBe(200);
    expect(restricted.json.nodes.some(node => created.includes(node.id))).toBe(false);
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language: 'en' } });
    for (const id of created.reverse()) await deleteCompanyWithFacilities(request, token, id);
  }
});

/** A synthetic wide holding. The tree response alone is replaced on both authenticated hosts. */
function largeChartFixture(): CompanyTreeDTO {
  const nodes: CompanyTreeNodeDTO[] = [];
  function companyNode(id: string, parentId: string, name: string, nodeType: CompanyTreeNodeDTO['nodeType'], label?: string, slot = 0) {
    nodes.push({ id, parentId, kind: 'company', nodeType, name, actions: [], holdsRecords: false, active: true,
      chartSector: label ? { label, paletteSlot: slot } : null });
  }
  companyNode('holding', 'org', 'Ahlatcı Holding', 'holding');
  companyNode('gas-group', 'holding', 'Natural gas companies', 'sector_group');
  companyNode('gas', 'gas-group', 'Ahlatcı Doğal Gaz', 'company', 'Natural gas');
  companyNode('denizli', 'gas', 'Enerya Denizli', 'child_company', 'Natural gas');
  companyNode('konya', 'gas', 'Enerya Konya', 'child_company', 'Natural gas');
  companyNode('health', 'holding', 'Çorum Sağlık', 'company', 'Health', 1);
  for (let i = 2; i < 13; i++) companyNode('sector-' + i, 'holding', 'Company ' + i, 'company', 'Sector ' + i, i % 12);
  for (let i = 0; i < 180; i++) {
    nodes.push({ id: 'site-' + i, parentId: i % 2 ? 'konya' : 'denizli', kind: 'location', nodeType: null,
      name: i >= 178 ? 'Acıpayam RMS-A' : 'Station ' + i, actions: [], holdsRecords: false, active: true });
  }
  return { organisationId: 'org', chartRootIds: ['holding'], nodes, people: [] };
}

test('large mock hierarchy fits and navigates by company and location on both hosts', async ({ page }) => {
  const tree = largeChartFixture();
  await login(page, ADMIN_EMAIL);
  await page.route('**/api/v1/company-tree', route => route.fulfill({ json: tree }));
  for (const path of ['/subsidiaries', '/users?view=tree']) {
    await page.goto(path);
    const viewport = page.getByTestId('chart-viewport');
    const cards = viewport.locator('[data-card]');
    await expect(cards).toHaveCount(16);
    await expect(page.getByTestId('chart-legend').getByRole('listitem')).toHaveCount(13);
    await expect(page.getByTestId('tree-node-health')).toContainText('Health');
    await expect(page.getByTestId('tree-node-denizli')).toContainText('Natural gas');
    const bounds = await viewport.boundingBox();
    expect(bounds).toBeTruthy();
    async function expectFit() {
      const rects = await cards.evaluateAll(items => items.map(item => {
        const { left, top, right, bottom } = item.getBoundingClientRect();
        return { left, top, right, bottom };
      }));
      const box = await viewport.boundingBox();
      expect(rects.every(r => r.left >= box!.x && r.right <= box!.x + box!.width + 1 &&
        r.top >= box!.y && r.bottom <= box!.y + box!.height + 1)).toBe(true);
    }
    await expectFit();
    const stage = viewport.locator(':scope > div');
    const transform = () => stage.evaluate(el => getComputedStyle(el).transform);
    const fitted = await transform();
    for (let repeat = 0; repeat < 2; repeat++) {
      await page.getByRole('button', { name: enSubsidiaries.chart.zoomIn }).click();
      await expect.poll(transform).not.toBe(fitted);
      const beforePan = await transform();
      const rect = await viewport.boundingBox();
      await page.mouse.move(rect!.x + 5, rect!.y + 5);
      await page.mouse.down();
      await page.mouse.move(rect!.x + 55, rect!.y + 35, { steps: 3 });
      await page.mouse.up();
      await expect.poll(transform).not.toBe(beforePan);
      const beforeWheel = await transform();
      await page.mouse.wheel(0, -100);
      await expect.poll(transform).not.toBe(beforeWheel);
      await page.getByRole('button', { name: enSubsidiaries.chart.zoomOut }).click();
      await page.getByRole('button', { name: enSubsidiaries.chart.fit, exact: true }).click();
      await expect.poll(transform).toBe(fitted);
    }
    await page.getByRole('button', { name: 'Hide what is under Ahlatcı Doğal Gaz' }).click();
    await expect(viewport.getByText('2 hidden')).toBeVisible();
    await page.getByRole('searchbox').fill('ACIPAYAM RMS-A');
    await expect(page.getByRole('button', { name: /Acıpayam RMS-A/ })).toHaveCount(2);
    await page.getByRole('button', { name: 'Acıpayam RMS-A Enerya Denizli' }).press('Enter');
    await expect(page.getByTestId('tree-panel-name')).toHaveText('Enerya Denizli');
    const location = page.getByTestId('panel-node-site-178');
    await expect(location).toBeInViewport();
    await expect(location).toHaveAttribute('aria-current', 'true');
    await location.evaluate(button => { button.closest('ul')!.scrollTop = 0; });
    await expect(location).not.toBeInViewport();
    await page.getByRole('searchbox').fill('Acıpayam');
    await page.getByRole('button', { name: 'Acıpayam RMS-A Enerya Denizli' }).press('Enter');
    await expect(location).toBeInViewport();
    await page.getByRole('button', { name: enSubsidiaries.chart.close }).press('Enter');
    const owner = page.getByTestId('tree-node-denizli');
    await expect(owner).toBeFocused();
    await expect(owner).toContainText('90');
    const centered = await transform();
    const card = await owner.boundingBox();
    await page.mouse.move(card!.x + 15, card!.y + 10);
    await page.mouse.down();
    // End outside the button so releasing the drag cannot also activate the card.
    await page.mouse.move(card!.x + card!.width + 10, card!.y + 30, { steps: 3 });
    await page.mouse.up();
    expect(await transform()).toBe(centered);
    // Tab into another branch at reading zoom. The chart camera brings focus
    // into view without introducing a separate native scroll offset.
    const lastCompany = viewport.getByTestId('tree-node-sector-12');
    await viewport.getByTestId('tree-node-sector-11').focus();
    await page.keyboard.press('Tab');
    await expect(lastCompany).toBeFocused();
    await expect(lastCompany).toBeInViewport();
    expect(await viewport.evaluate(box => [box.scrollLeft, box.scrollTop])).toEqual([0, 0]);
    await page.getByRole('button', { name: enSubsidiaries.chart.fit, exact: true }).click();
    await expectFit();
  }
});

test('chart loading, retry, empty and access refusal states clear the previous forest', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  let status = 503;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/v1/company-tree', async route => {
    await delayed;
    await route.fulfill(status === 200 ? { json: { organisationId: 'fixture', nodes: [], people: [], chartRootIds: [] } }
      : { status, json: { statusCode: status, code: status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'internal_error' } });
  });
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('company-tree-loading')).toBeVisible();
  release();
  await expect(page.getByTestId('company-tree-failed')).toBeVisible();
  status = 200;
  await page.getByRole('button', { name: enSubsidiaries.companyTree.retry }).click();
  await expect(page.getByTestId('company-tree-empty')).toBeVisible();
  for (const [code, state] of [[401, 'unauthorized'], [403, 'forbidden']] as const) {
    status = code;
    await page.reload();
    await expect(page.getByTestId('company-tree-' + state)).toBeVisible();
    await expect(page.getByTestId('chart-viewport')).toHaveCount(0);
  }
});

test('the company picker opens the chart for the newly selected membership', async ({ page }) => {
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('tree-node-' + SUB.energy)).toBeVisible();
  await page.getByTestId('switch-company').click();
  await page.getByTestId('membership-tile-' + SUB.gas).click();
  await page.waitForURL(url => url.pathname !== '/select-company');
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('tree-node-' + SUB.gas)).toBeVisible();
  await page.getByRole('searchbox').fill('TonyAI Energy');
  await expect(page.getByText(enSubsidiaries.chart.noResults)).toBeVisible();
});

test('a standard user has no chart entry point on either host', async ({ page }) => {
  await login(page, ENTRY_EMAIL, { membership: SUB.energy });
  let chartReads = 0;
  page.on('request', req => { if (req.url().endsWith('/company-tree')) chartReads++; });
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('register-row-' + SUB.energy)).toBeVisible();
  await expect(page.getByTestId('companies-view-tree')).toHaveCount(0);
  await page.goto('/users?view=tree');
  await expect(page.getByText(enUsers.forbiddenTitle, { exact: true })).toBeVisible();
  await expect(page.getByTestId('users-view-tree')).toHaveCount(0);
  await expect(page.getByTestId('chart-viewport')).toHaveCount(0);
  expect(chartReads).toBe(0);
});

test('a denied panel write rechecks access and removes a revoked chart', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  const tree = largeChartFixture();
  tree.nodes.find(n => n.id === 'denizli')!.actions = ['retire'];
  let denied = false;
  const refusal = { status: 403, json: { code: 'forbidden', statusCode: 403 } };
  await page.route('**/api/v1/company-tree', route => route.fulfill(denied ? refusal : { json: tree }));
  await page.route('**/api/v1/company-tree/retire', route => {
    denied = true;
    return route.fulfill(refusal);
  });
  await page.goto('/subsidiaries');
  await select(page, 'denizli');
  await page.getByTestId('tree-action-retire').click();
  await page.getByTestId('tree-retire-submit').click();
  await expect(page.getByTestId('company-tree-forbidden')).toBeVisible();
  await expect(page.getByTestId('chart-viewport')).toHaveCount(0);
  await expect(page.getByTestId('tree-panel')).toHaveCount(0);
});

test('a super admin sees child creation only at parents which accept child companies', async ({ page }) => {
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  const response = largeChartFixture();
  for (const node of response.nodes.filter(node => node.kind === 'company')) node.actions = ['add_company'];
  await page.route('**/api/v1/company-tree', route => route.fulfill({ json: response }));
  for (const path of ['/subsidiaries', '/users?view=tree']) {
    await page.goto(path);
    const holding = await select(page, 'holding');
    await expect(holding.getByTestId('tree-action-add_company')).toHaveCount(0);
    await holding.getByTestId('panel-node-gas-group').click();
    await expect(page.getByTestId('tree-panel-name')).toHaveText('Natural gas companies');
    await expect(page.getByTestId('tree-action-add_company')).toHaveCount(0);
    const company = await select(page, 'gas');
    await expect(company.getByTestId('tree-action-add_company')).toBeVisible();
  }
});
