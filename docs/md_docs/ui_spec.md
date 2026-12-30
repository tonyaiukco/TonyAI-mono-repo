# UI Specification: TonyAI Enterprise

## 1. Design Philosophy
The interface must convey trust, precision, and control. It is designed for data dense sustainability, compliance, and carbon reporting workflows. The experience should be data first, highly readable, and efficient without creating cognitive overload.

## 2. Visual Identity and Color Palette

### Backgrounds and borders

Use the semantic background, card and border tokens in [globals.css](../../apps/web/app/globals.css). Keep the palette there so a theme change applies across screens.

### Typography
- One font for every page: `Inter`, for headings, text and figures alike. Figures use tabular numerals (`tabular-nums`) so columns of numbers align.
- Monospace (`JetBrains Mono`) only for machine identifiers and raw source text: record IDs, invoice, plate and account numbers, country and geography codes, error digests, language codes and values quoted as spelled in an uploaded file.
- Page title: `text-2xl font-semibold`; the line beneath it: `mt-1 text-sm text-muted-foreground`; a section heading: `text-lg font-semibold`. Headings use the `foreground` colour token, never a fixed hex.

### Action and scope colours

Use the semantic primary, destructive and chart tokens from the theme. For annual progress use the [five-state matrix](../../apps/web/components/dashboard/annual-matrix.tsx) and its accessible labels. Keep state meaning visible without colour.

## 3. Layout Architecture
- **Sidebar:** left, `280px`, collapsible to icons; primary navigation with Lucide icons.
- **Page header:** the page title and the page's own controls. The dashboard's is `64px` high and sticky.
- **Right side drawer:** an overlay panel for quick view and record detail.

## 4. Responsive Behaviour
- Desktop: multi column layouts, data dense tables and cards shown fully.
- Narrow screens: cards stack, filters wrap, and tables and the matrix scroll horizontally.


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
- Clicking or using the keyboard on an actionable annual cell opens the detail sheet. Closing it restores focus to the trigger.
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
- Sidebar icon size: `20px` (`h-5 w-5`)
- Inline action icon size: `16px`
- Status icons should be simple and recognisable

## 10. UI Tone
The platform should feel credible, calm, structured, and professional. It should look like enterprise reporting software rather than a consumer dashboard.

## 11. Terminology

Use the [screen terminology decision](../decisions/log/2026-12.md#d-20261201-03) and [bulk upload clarification](../decisions/log/2026-12.md#d-20261209-03). A location row is **Konum** in Turkish UI copy and **Location** in English. Reports retain their separate facility terminology. Keep the GHG Protocol location-based Scope 2 method distinct from a physical location.

Use the corresponding TR/EN catalogue for each surface. Preserve message keys, API fields and identifiers such as `locationId` and `location_not_found`. Review translations in context, including Turkish suffixes.
