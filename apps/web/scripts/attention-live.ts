import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import { type BrowserRequest, home, origin, workspacePage } from './outbox-live.js';

async function preferences(page: Page, personal: boolean) {
  await page.goto(`${origin}/attention`);
  const open = page.getByRole('button', { name: 'Notifications', exact: true });
  const show = async () => {
    await open.click();
    if (!personal) await page.getByRole('button', { name: 'Workspace alerts' }).click();
    await page
      .getByRole('heading', { name: personal ? 'Private updates' : 'Team alerts' })
      .waitFor();
  };
  await show();
  const enabled = page.getByLabel('Send notifications');
  await enabled.check();
  const target = page.getByRole('combobox', {
    name: personal ? 'My account' : 'Channel',
    exact: true,
  });
  const value = personal ? 'U0REVIEW' : 'CTEAM';
  await target.selectOption(value);
  await page.getByLabel('A teammate comments').check();
  if (personal) await page.getByLabel('A teammate asks me to review an issue').check();
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().endsWith('/v1/attention-notifications'),
  );
  await page.getByRole('button', { name: 'Save preferences' }).click();
  assert.equal((await saved).status(), 200);
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await show();
  assert.ok(await enabled.isChecked());
  assert.equal(await target.inputValue(), value);
  assert.ok(await page.getByLabel('A teammate comments').isChecked());
}

export async function attentionBrowser(
  owner: BrowserRequest,
  reviewer: BrowserRequest,
  teammate: string,
  create: () => Promise<string>,
  notify: (kind: string, channels: string[]) => Promise<void>,
) {
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    const desktop = await workspacePage(browser, owner, 1360, errors);
    const phone = await workspacePage(browser, reviewer, 390, errors);
    await home(desktop, 0, 0, 0);
    await preferences(desktop, false);
    await preferences(phone, true);
    const issue = await create();
    const link = `${origin}/attention?item=${issue}`;
    await notify('opened', ['CTEAM']);
    await home(desktop, 1, 0, 0);
    await desktop.getByRole('link', { name: 'View all 1 →' }).click();
    await desktop.locator('a.work-grid').filter({ hasText: 'Contacts' }).click();
    const panel = desktop.getByRole('dialog');
    await panel.getByLabel('Assign to', { exact: true }).selectOption(teammate);
    await panel.getByText('In progress', { exact: true }).waitFor();
    await notify('assign', ['CTEAM', 'DREVIEW']);
    await home(phone, 1, 0, 1);
    await phone.getByRole('link', { name: 'View all 1 →' }).click();
    await phone.getByRole('button', { name: /Assigned to me 1/ }).click();
    await phone.locator('a.work-grid').filter({ hasText: 'Contacts' }).click();
    const mobile = phone.getByRole('dialog');
    await mobile.getByLabel('Comment', { exact: true }).waitFor();
    assert.equal(await mobile.getByLabel('Assign to', { exact: true }).count(), 0);
    const note = 'Please confirm this private fixture note.';
    await panel.getByLabel('Notify with comment').selectOption(teammate);
    await panel.getByLabel('Comment', { exact: true }).fill(note);
    await panel.getByRole('button', { name: 'Comment', exact: true }).click();
    await panel.getByText(note).waitFor();
    await notify('comment', ['CTEAM', 'DREVIEW']);
    await phone.goto(link);
    await mobile.getByText(note).waitFor();
    const resolve = async (page: Page, text: string) => {
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Comment', { exact: true }).fill(text);
      await dialog.getByRole('button', { name: 'Resolve with note' }).click();
      await dialog.getByRole('button', { name: 'Reopen issue' }).waitFor();
      await dialog.getByText(text).waitFor();
    };
    await resolve(phone, 'Checked the contact update.');
    await notify('resolve', ['CTEAM', 'DREVIEW']);
    await home(desktop, 0, 0, 0);
    await home(phone, 0, 0, 0);
    await desktop.goto(`${origin}/attention`);
    await desktop.getByRole('button', { name: /View resolved items/ }).click();
    await desktop.locator('a.work-grid').filter({ hasText: 'Contacts' }).click();
    await panel.getByRole('button', { name: 'Reopen issue' }).click();
    await panel.getByText('Reopened', { exact: true }).waitFor();
    await notify('reopened', ['CTEAM', 'DREVIEW']);
    await home(phone, 1, 0, 1);
    // A mute applies to the teammate's alerts, while a shared channel
    // remains subscribed. Follow it with a fresh read in the owner's session.
    await phone.goto(link);
    await mobile.getByRole('button', { name: 'Mute for 24h' }).click();
    await mobile.getByText('Mute', { exact: true }).waitFor();
    await desktop.goto(link);
    await panel.getByLabel('Comment', { exact: true }).fill('Rechecked the private fixture note.');
    await panel.getByRole('button', { name: 'Comment', exact: true }).click();
    await panel.getByText('Rechecked the private fixture note.').waitFor();
    await notify('comment', ['CTEAM']);
    await panel.getByRole('button', { name: 'Assign to me' }).click();
    await panel.getByText('Claimed', { exact: true }).waitFor();
    await home(desktop, 1, 0, 1);
    await home(phone, 1, 0, 0);
    await desktop.goto(link);
    await resolve(desktop, 'Reviewed again with the team.');
    await notify('resolve', ['CTEAM']);
    await home(desktop, 0, 0, 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
