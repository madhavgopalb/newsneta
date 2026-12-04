const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const page = fs.readFileSync(path.join(root, "index.html"), "utf8");
const netlify = fs.readFileSync(path.join(root, "netlify.toml"), "utf8");

test("global header exposes functional navigation actions without social links", () => {
  const header = page.match(/<header class="header"[\s\S]*?<\/header>/)?.[0] || "";
  assert.match(header, /id="menuToggle"/);
  assert.match(header, /id="adminLoginBtn"/);
  assert.match(header, /id="headerSearchBtn"/);
  assert.match(header, /id="notificationBtn"/);
  assert.doesNotMatch(header, /main-socials|facebook|instagram|whatsapp/);
});

test("drawer and ribbon are rendered from the shared category and district masters", () => {
  assert.match(page, /function drawerNavMarkup\(\)/);
  assert.match(page, /categories\.map\(\(\[id,label\]\)=>/);
  assert.match(page, /\[\.\.\.districts\[id\]\]/);
  assert.match(page, /function setupNav\(\)/);
});

test("editorial ribbon includes General and Devotional in the approved order", () => {
  const block = page.match(/const categories = \[([\s\S]*?)\n\];/)?.[1] || "";
  const ids = [...block.matchAll(/\["([^"]+)","[^"]+"\]/g)].map(match=>match[1]);
  assert.deepEqual(["home", ...ids], [
    "home","latest","international","telangana","ap","politics","general","crime","lifestyle",
    "devotional","cinema","business","sports","health","education","special","advertisements"
  ]);
});

test("new categories use all supported interface translations", () => {
  assert.match(page, /general:"సాధారణ వార్తలు"/);
  assert.match(page, /devotional:"ఆధ్యాత్మికం"/);
  assert.match(page, /general:"सामान्य समाचार"/);
  assert.match(page, /devotional:"आध्यात्मिक"/);
  assert.match(page, /\["general","General"\]/);
  assert.match(page, /\["devotional","Devotional"\]/);
});

test("category routes survive direct access and browser history", () => {
  assert.match(netlify, /from = "\/category\/\*"/);
  assert.match(page, /function categoryFromPath\(pathname = location\.pathname\)/);
  assert.match(page, /function navigateToCategory\(category/);
  assert.match(page, /history\.pushState\(\{category\}/);
  assert.match(page, /window\.addEventListener\("popstate"/);
});

test("home, quick latest and footer destinations use permanent actionable routes", () => {
  assert.match(page, /nav\.innerHTML = `<a href="\/" data-home="true"/);
  assert.match(page, /id="quickLatest" href="\/category\/latest" data-category-tile="latest"/);
  assert.match(page, /href="\/category\/national" data-category-tile="national"/);
  assert.match(page, /href="\/category\/international" data-category-tile="international"/);
  assert.match(page, /id="footerNewsroomLogin"/);
  assert.match(page, /footerNewsroomLogin"\)\?\.addEventListener/);
});

test("story links are permanent and article images reserve layout space", () => {
  assert.match(page, /function storyHref\(story\)/);
  assert.match(page, /href="\$\{escapeAttr\(storyHref\(story\)\)\}"/);
  assert.match(page, /width="640" height="360"/);
  assert.match(page, /fetchpriority="high"/);
});

test("mobile navigation is isolated, scrollable, and moves account actions into the drawer", () => {
  assert.match(page, /\.nav\{display:flex;[^}]*overflow-x:auto/);
  assert.match(page, /\.menu-drawer\{inset:0 0 0 auto;transform:translateX\(100%\)/);
  assert.match(page, /data-drawer-action="login"/);
  assert.match(page, /data-drawer-action="notifications"/);
  assert.match(page, /document\.body\.classList\.add\("lock"\)/);
  assert.match(page, /event\.key !== "Tab"/);
  assert.doesNotMatch(page, /id="menuRefreshStatus"/);
});

test("district master and canonical regional paths include current supported districts", () => {
  const master = page.match(/const districts = \{([\s\S]*?)\n\};/)?.[1] || "";
  const tg = master.match(/telangana:\s*\[([\s\S]*?)\]\s*,\s*ap:/)?.[1] || "";
  const ap = master.match(/ap:\s*\[([\s\S]*?)\]\s*$/)?.[1] || "";
  assert.equal((tg.match(/"[^"]+"/g) || []).length, 33);
  assert.equal((ap.match(/"[^"]+"/g) || []).length, 28);
  assert.match(ap, /"Markapuram"/);
  assert.match(ap, /"Polavaram"/);
  assert.match(page, /return district \? `\$\{base\}\/\$\{districtSlug\(district\)\}` : base/);
  assert.match(netlify, /from = "\/telangana\/\*"/);
  assert.match(netlify, /from = "\/andhra-pradesh\/\*"/);
});

test("mobile district links stay visible above the generic white-on-red navigation rule", () => {
  const genericMobileLinks = page.indexOf(".nav a,.nav-trigger{font-size:13px");
  const districtOverride = page.indexOf(".nav .district-submenu a{display:flex!important", genericMobileLinks);
  assert.ok(genericMobileLinks > -1);
  assert.ok(districtOverride > genericMobileLinks);
  assert.match(page.slice(districtOverride, districtOverride + 420), /color:#111827!important/);
  assert.match(page.slice(districtOverride, districtOverride + 420), /background:#fff!important/);
  assert.match(page, /max-height:min\(52dvh,420px\)/);
});

test("article sharing uses a permanent article URL and an inline five-action share row", () => {
  assert.match(page, /new URL\(`\/news\/\$\{encodeURIComponent\(identity\)\}`/);
  for (const platform of ["facebook", "whatsapp", "twitter", "linkedin", "copy"]) {
    assert.match(page, new RegExp(`data-social-share="${platform}"`));
  }
  assert.match(page, /id="storyShareStatus"/);
  assert.doesNotMatch(page, /id="storyShareMenu"/);
  assert.doesNotMatch(page, /id="storyFollowBtn"|For More, Follow Us/);
  assert.match(netlify, /from = "\/news\/\*"/);
});
