import { chromium } from 'playwright';
import dotenv from 'dotenv';
import { appendFileSync, existsSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __dir   = dirname(fileURLToPath(import.meta.url));
const SESSION = join(__dir, 'session.json');
const LOG     = join(__dir, 'transfer.log');
const DEBUG   = process.argv.includes('--debug');
const SETUP   = process.argv.includes('--setup');
const CI      = process.env.GITHUB_ACTIONS === 'true';

const EMAIL      = process.env.TN_EMAIL;
const PASSWORD   = process.env.TN_PASSWORD;
const MIN_AMOUNT = parseFloat(process.env.MIN_AMOUNT ?? '0');

const PAGONUBE_URL = 'https://vikenhome3.mitiendanube.com/admin/nuvempago/';

async function saveSession(context) {
  const cookies = await context.cookies();
  writeFileSync(SESSION, JSON.stringify({ cookies, origins: [] }));
}

function log(msg) {
  const line = `[${new Date().toLocaleString('es-AR')}] ${msg}`;
  console.log(line);
  try { appendFileSync(LOG, line + '\n'); } catch {}
}

async function screenshot(page, name) {
  if (!DEBUG) return;
  await page.screenshot({ path: join(__dir, `${name}.png`), fullPage: true }).catch(() => {});
}

async function login(page, context) {
  log('Sin sesión activa — iniciando login...');
  await page.goto('https://www.tiendanube.com/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);

  const emailLoginBtn = page.locator('a, button').filter({ hasText: /ingresar con e-mail|continuar con e-mail/i }).first();
  if (await emailLoginBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await emailLoginBtn.click();
    await page.waitForTimeout(2000);
  }

  await page.locator('#user-mail').fill(EMAIL, { force: true });
  await page.locator('#user-password, input[type="password"]').first().fill(PASSWORD, { force: true });
  await page.locator('button').filter({ hasText: /^ingresar$|^entrar$/i }).first().click();

  await page.waitForURL(/admin/, { timeout: 25000 });
  await saveSession(context);
  log('Login exitoso ✓');
}

async function setupSession() {
  console.log('\n=== MODO SETUP ===');
  console.log('Se abrirá el browser. Hacé login manualmente:');
  console.log('  1. Ingresá email y contraseña');
  console.log('  2. Completá el código 2FA');
  console.log('  3. Marcá "Continuar desconectado 30 días"');
  console.log('  4. Esperá a que cargue el admin de TiendaNube');
  console.log('El script guarda la sesión automáticamente cuando llegás al admin.\n');

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  await page.goto('https://www.tiendanube.com/login', { waitUntil: 'domcontentloaded' });
  console.log('Esperando que completes el login...');
  await page.waitForURL(/mitiendanube\.com\/admin/, { timeout: 120000 });

  await saveSession(context);
  console.log('\n✓ Sesión guardada. El script automático funcionará por los próximos 30 días.\n');
  await browser.close();
}

function getPaymentsFrame(page) {
  return page.frames().find(f => f.url().includes('services-financials')) || null;
}

async function navigateToBalance(page) {
  const frame = await waitForPaymentsFrame(page);
  if (!frame) return;

  log('iframe URL: ' + frame.url());

  // Use evaluate() to click directly in the browser context — avoids DOM detachment issues
  // caused by React re-renders between Playwright's element resolution and click attempt.
  for (const text of ['Inicio', 'Home', 'Pago Nube', 'Billetera', 'Balance', 'Resumen', 'Dashboard', 'Saldo']) {
    try {
      const clicked = await frame.evaluate((searchText) => {
        const re = new RegExp(`^${searchText}$`, 'i');
        const el = [...document.querySelectorAll('a, button, span, div, li')]
          .find(e => re.test(e.innerText?.trim()));
        if (el) { el.click(); return true; }
        return false;
      }, text);

      if (clicked) {
        log(`iframe: navegando a "${text}"...`);
        await frame.waitForTimeout(3000);
        return;
      }
    } catch {}
  }

  log('No se encontró nav de balance — usando vista actual.');
}

async function waitForPaymentsFrame(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const frame = getPaymentsFrame(page);
    if (frame) return frame;
    await page.waitForTimeout(1500);
  }
  const urls = page.frames().map(f => f.url()).filter(u => u && u !== 'about:blank');
  log('TODOS los frames: ' + (urls.join(' | ') || 'ninguno'));
  return null;
}

async function waitForFrameContent(frame, timeout = 40000) {
  // Wait for the SPA to finish loading balance data (contains a $ amount)
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const txt = await frame.evaluate(() => document.body.innerText).catch(() => '');
    if (txt.includes('$') && txt.trim().length > 50) return txt;
    await frame.waitForTimeout(2000);
  }
  // Return whatever we have for logging
  return await frame.evaluate(() => document.body.innerText).catch(() => '');
}

async function getAvailableAmount(page) {
  const frame = await waitForPaymentsFrame(page);

  let txt;
  if (frame) {
    txt = await waitForFrameContent(frame);
  } else {
    log('iframe services-financials no encontrado — buscando saldo en página principal...');
    await page.waitForTimeout(3000);
    txt = await page.evaluate(() => document.body.innerText).catch(() => '');
  }
  if (!txt || txt.trim().length < 20) { log('ERROR: No se pudo leer contenido de Pago Nube'); return null; }
  // Repo is public: never log the sales table (customer names and amounts)
  log('Texto contenido (sin tabla de pagos):\n' + txt.split(/\n\s*Pagos\s*\n/)[0].slice(0, 500));

  const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);

  // Intento 1: buscar "saldo disponible" y luego el monto en las siguientes líneas
  for (let i = 0; i < lines.length; i++) {
    if (/saldo disponible/i.test(lines[i])) {
      for (let j = i; j < Math.min(i + 6, lines.length); j++) {
        const m = lines[j].match(/\$\s*([\d.,]+)/);
        if (m) return parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
      }
    }
  }

  // Intento 2: buscar "disponible" genérico seguido de monto
  for (let i = 0; i < lines.length; i++) {
    if (/disponible/i.test(lines[i])) {
      for (let j = i; j < Math.min(i + 6, lines.length); j++) {
        const m = lines[j].match(/\$\s*([\d.,]+)/);
        if (m) return parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
      }
    }
  }

  // Intento 3: buscar "retirar" o "transferir" y el monto cercano
  for (let i = 0; i < lines.length; i++) {
    if (/retirar|transferir/i.test(lines[i])) {
      for (let j = Math.max(0, i - 4); j < Math.min(i + 4, lines.length); j++) {
        const m = lines[j].match(/\$\s*([\d.,]+)/);
        if (m) return parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
      }
    }
  }

  // Intento 4: cualquier monto en pesos presente en el iframe
  const allAmounts = txt.match(/\$\s*([\d.,]+)/g);
  log('Montos encontrados en iframe: ' + (allAmounts ? allAmounts.join(', ') : 'ninguno'));

  return null;
}

async function clickTransfer(page) {
  const frame = await waitForPaymentsFrame(page);
  const ctx = frame || page;
  for (const sel of ['button:has-text("Transferir")', 'a:has-text("Transferir")', 'button:has-text("Retirar")']) {
    const btn = ctx.locator(sel).first();
    if (await btn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await btn.click();
      return true;
    }
  }
  return false;
}

// "Finanzas" redesign (Dec/2026): a floating popover can cover the checkbox/buttons and
// swallow clicks. Close it via its own button if it has one, then hide any that remains.
async function dismissPopovers(ctx) {
  const popover = ctx.locator('#nimbus-popover-floating').first();
  if (await popover.isVisible().catch(() => false)) {
    const text = await popover.innerText().catch(() => '');
    log('Popover tapando la pantalla, cerrándolo: ' + text.replace(/\s+/g, ' ').slice(0, 200));
    const closeBtn = popover.locator('button')
      .filter({ hasText: /^\s*(entendido|cerrar|listo|ok|omitir|ahora no)\s*$/i }).first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: 3000 }).catch(() => {});
    }
  }
  await ctx.evaluate(() => document.querySelectorAll('#nimbus-popover-floating')
    .forEach(el => el.style.setProperty('display', 'none', 'important'))).catch(() => {});
}

// The popover can show up after dismissPopovers() ran, so a mouse click may still land on
// it. Dispatch the click on the element itself: whatever is floating on top is irrelevant.
// Exactly one click, never retried: the last button moves money.
async function clickThrough(ctx, locator) {
  await dismissPopovers(ctx);
  await locator.evaluate(el => el.click(), null, { timeout: 10000 });
}

// TiendaNube added an intermediate "¿Cuánto querés transferir?" screen (Jul/2026)
// between the balance-page Transferir click and the final review/confirm screen.
async function selectFullAmount(page) {
  await page.waitForTimeout(1500);
  const frame = await waitForPaymentsFrame(page);
  const ctx = frame || page;
  const checkboxLabel = ctx.locator('text=Transferir total disponible').first();
  if (!(await checkboxLabel.isVisible({ timeout: 5000 }).catch(() => false))) {
    return true; // this screen didn't appear — old flow, nothing to do here
  }
  await clickThrough(ctx, checkboxLabel);
  await page.waitForTimeout(1000);
  const continueBtn = ctx.locator('[data-testid="actContinue"]');
  if (!(await continueBtn.isEnabled({ timeout: 3000 }).catch(() => false))) {
    log('ERROR: checkbox "Transferir total disponible" tildado pero no aparece "Continuar" habilitado.');
    return false;
  }
  await clickThrough(ctx, continueBtn);
  log('Monto completo seleccionado, "Continuar" clickeado ✓');
  await page.waitForTimeout(2500);
  return true;
}

async function confirmTransfer(page) {
  await page.waitForTimeout(1500);
  const frame = await waitForPaymentsFrame(page);
  const ctx = frame || page;
  const btn = ctx.locator('button:has-text("Transferir")').first();
  if (!(await btn.isVisible({ timeout: 5000 }).catch(() => false))) {
    log('ERROR: no se encontró el botón "Transferir" en la pantalla de confirmación final.');
    return false;
  }
  await clickThrough(ctx, btn);
  await page.waitForTimeout(3000);

  // Verify we actually left the review screen instead of trusting a silent click
  const text = await ctx.evaluate(() => document.body.innerText).catch(() => '');
  if (/revis[áa] los detalles/i.test(text)) {
    log('ERROR: sigue en la pantalla de revisión — el click en "Transferir" no confirmó la transferencia.');
    return false;
  }
  log('Confirmación final ✓');
  return true;
}

async function run() {
  if (SETUP) return setupSession();
  log('=== Verificando saldo Pago Nube ===');

  const browser = await chromium.launch({ headless: !DEBUG });
  const contextOpts = existsSync(SESSION) ? { storageState: SESSION } : {};
  const context = await browser.newContext({ ...contextOpts, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  try {
    await page.goto(PAGONUBE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (!page.url().includes('mitiendanube.com/admin')) {
      if (CI) {
        log('SESIÓN VENCIDA — GitHub enviará email de notificación.');
        log('Solución: correr "node transfer.js --setup" en tu PC y subir session.json como secreto TN_SESSION.');
        await browser.close();
        process.exit(1);
      }
      await login(page, context);
      await page.goto(PAGONUBE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    // Esperar que cargue la SPA
    await page.waitForFunction(
      () => !document.querySelector('[class*="spinner"], [class*="loading"]'),
      { timeout: 20000 }
    ).catch(() => {});
    await page.waitForTimeout(3000);

    if (DEBUG) await screenshot(page, 'pagonube-page');

    await navigateToBalance(page);
    const amount = await getAvailableAmount(page);

    if (amount === null) {
      log('No se pudo detectar el saldo. Revisá los logs.');
      await browser.close();
      return;
    }

    log(`Saldo disponible: $${amount.toFixed(2)}`);

    if (amount <= MIN_AMOUNT) {
      log('Sin saldo para transferir.');
      await saveSession(context);
      await browser.close();
      return;
    }

    const clicked = await clickTransfer(page);
    if (!clicked) {
      log('ERROR: No se encontró el botón Transferir.');
      await browser.close();
      return;
    }
    log('Botón "Transferir" clickeado ✓');

    const confirmed = (await selectFullAmount(page)) && (await confirmTransfer(page));
    await saveSession(context);

    if (confirmed) {
      log(`✓ TRANSFERENCIA COMPLETADA — $${amount.toFixed(2)} enviados.`);
    } else {
      log('✗ TRANSFERENCIA NO CONFIRMADA — revisar manualmente (posible cambio de UI en TiendaNube).');
      await browser.close();
      if (CI) process.exit(1);
      return;
    }

  } catch (err) {
    log(`ERROR: ${err.message}`);
    process.exitCode = 1; // so GitHub marks the run as failed and sends the email
  }

  await browser.close();
}

run().catch(err => { log(`FATAL: ${err.message}`); process.exitCode = 1; });
