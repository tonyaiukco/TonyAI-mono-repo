# UI Specification: TonyAI Enterprise

## 1. Design Philosophy
The interface must convey trust, precision, and control. It is designed for data dense sustainability, compliance, and carbon reporting workflows. The experience should be data first, highly readable, and efficient without creating cognitive overload.

## 2. Visual Identity and Color Palette

### Backgrounds
- Primary background: `Slate 50` `#F8FAFC`
- Surface and cards: `White` `#FFFFFF`

### Borders
- Default border: `Slate 200` `#E2E8F0`

### Typography
- One font for every page: `Inter`, for headings, text and figures alike. Figures use tabular numerals (`tabular-nums`) so columns of numbers align.
- Monospace (`JetBrains Mono`) only for machine identifiers and raw source text: record IDs, invoice, plate and account numbers, country and geography codes, error digests, language codes and values quoted as spelled in an uploaded file.
- Page title: `text-2xl font-semibold`; the line beneath it: `mt-1 text-sm text-muted-foreground`; a section heading: `text-lg font-semibold`. Headings use the `foreground` colour token, never a fixed hex.

### Action Colors
- Primary and success: `Emerald 600` `#059669`
- Warning and pending: `Amber 500` `#F59E0B`
- Critical and missing: `Red 600` `#DC2626`

### Scope Colors
- Scope 1: `Blue 600`
- Scope 2: `Cyan 500`
- Scope 3: `Indigo 500`

## 3. Layout Architecture

### Sidebar
- Position: left
- Width: `280px`
- Behaviour: fixed on desktop
- Contents: primary navigation with Lucide icons

### Header
- Position: top
- Height: `64px`
- Behaviour: sticky
- Contents: breadcrumbs, global filters, notifications, and profile menu

### Main Canvas
- Default padding: `p-6`
- Max width: `1600px`
- Behaviour: responsive and centered on ultra wide screens

### Right Side Drawer
- Width: `450px`
- Behaviour: overlay panel for quick view, record detail, or matrix triggered data entry

## 4. Responsive Behaviour

### Desktop
- Sidebar always visible
- Multi column layouts enabled
- Data dense tables and cards displayed fully

### Tablet
- Sidebar collapsible
- Grids reduce to fewer columns
- Filters may wrap onto multiple lines

### Mobile
- Sidebar hidden behind menu icon
- Cards stack vertically
- Tables scroll horizontally
- Matrix becomes horizontally scrollable
- Drawers use full height slide over pattern

## 5. Component Standards

### Cards
- Bordered
- Radius: `0.75rem`
- Shadow: subtle `shadow-sm`
- Use for summary metrics, charts, status panels, and grouped content

### Tables
- Sticky headers
- Row hover states
- Condensed padding for high data density
- Strong column labels
- Clear empty state and loading state

### Forms
- Labels positioned above inputs
- Inline validation messages
- Helper text where needed
- Required fields clearly marked

### Modals
- Centered
- Backdrop blur small
- Clear Cancel and Confirm actions
- Reserved for focused tasks and confirmations

### Drawers
- Slide from right
- Used for quick detail views, history inspection, and matrix triggered drill down
- Should not replace full pages for deep workflows

## 6. Interaction Patterns

### Hover
- A tracking-matrix cell opens a popover on click or Enter (not a hover tooltip): the cell's summary and two links, "Open in Data Entry" and "View record history" (Emissions, History tab, filtered to the pair). Text styled as a link must be one (UAT round 2, BUG-R2-06)
- Clickable cards and rows should have clear hover feedback

### Loading
- Use skeleton loaders for cards, charts, and table rows
- Avoid layout shift during data fetch

### Toasts
Use for:
- Draft Saved
- Submission Successful
- Sync Complete
- Calculation Error
- Upload Complete

### Transitions
- Minimal `150ms` fade or ease transitions
- Avoid decorative or complex animations

## 7. Status and State Styling

### Success
- Emerald accents
- Positive confirmation styling

### Warning
- Amber accents
- Used for anomalies, incomplete data, pending review

### Error
- Red accents
- Used for missing data, validation failure, calculation error

### Locked
- Muted styling
- Disabled controls
- Clear lock badge

### Read Only
- Inputs disabled
- Actions hidden or muted
- Clear visual distinction from editable mode

## 8. Density and Readability Rules
- Prioritise compact but readable layouts
- Use medium to high information density on enterprise pages
- Avoid excessive whitespace in tables and reporting views
- Keep visual hierarchy clear with spacing, headings, and card grouping
- Use monospace only for identifiers and raw source text, never for figures or the text beneath a heading

## 9. Iconography
- Use `Lucide React` exclusively
- Sidebar icon size: `18px`
- Inline action icon size: `16px`
- Status icons should be simple and recognisable

## 10. UI Tone
The platform should feel credible, calm, structured, and professional. It should look like enterprise reporting software rather than a consumer dashboard.
## 11. Terminology
Every screen, report, issuance and the bulk template names the three tiers of a tenant's data the same way. The requirement is the organisation-hierarchy spec. Until the `uat2-team-decisions-copy` change is archived, that spec is the delta at `uat2-team-decisions-copy`. Only the copy follows this table: message keys, API fields, error codes and identifiers (`wholeCompany`, `locations.*`, `location_not_found`, `locationId`) keep their names.

| Tier | TR heading, column or label | TR running text | EN |
|---|---|---|---|
| Tenant organisation | "Ana Şirket" | "ana şirket" | "Parent company" |
| Subsidiary | "Bağlı Şirket" | "bağlı şirket" | "Subsidiary" |
| Location row | "İşletme / Tesis" (plural "İşletmeler / Tesisler") | "tesis", with its own suffixes ("tesisi", "tesiste", "tesisten") | "Facility" (plural "Facilities") |
| Subsidiary as a whole, no facility | "Bağlı şirketin tamamı" | "bağlı şirketin tamamı" | "Whole subsidiary" |
| Subsidiary's free-text place field | "Adres / Konum" | — | "Address" |

Terms that keep their meaning:
- The GHG Protocol's location-based Scope 2 stays "konum bazlı" ("Kapsam 2 (konum bazlı)"), EN "location-based". It is a method, not a facility.
- The GHG reporting company in the marine gas oil note is "şirketiniz", EN "your company". It is the reporting company, not the parent company tier.
- Never use "Kuruluş", "Lokasyon", "Saha" or "Konum" (for a facility), nor "Organisation", "Location", "Site" or "Whole company" (EN), for a tier.
- Rewrite Turkish by hand, never by search and replace: the suffixes change with the word ("lokasyondan" becomes "tesisten").
