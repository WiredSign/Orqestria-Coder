---
name: visual-asset-brief
description: Use when a page, repository README or product needs an image, illustration, photo, hero banner, icon set, social graphic, mockup or product shot, when writing an image prompt or a brief for a designer, photographer or image generation model, or for art direction and visual consistency with the brand.
---
# Visual Asset Brief

## Start from the job
- Name where the image appears and what it must do there: explain a feature, set the mood of a hero, anchor a repository showcase `README.md`, show the real product, or guide the eye to the call to action. An image without a job is decoration; leave it out.
- Check what exists first: brand guidelines, existing illustrations and photos, icon set, color tokens. New assets extend that language instead of starting another.

## The brief
Write every brief with these parts, one or two lines each:
1. **Use case**: placement, size on screen, aspect ratio and the formats needed (e.g. 16:9 hero at 1600 px, 4:5 crop for mobile, or a wide repository `README.md` hero banner + 2-column showcase gallery).
2. **Subject**: who or what, doing what, in which setting. Concrete nouns and actions, not adjectives.
3. **Style**: photo, flat illustration, pixel-art scene, 3D render, line icon; the reference it should feel like, described in words, never "in the style of" a living artist or another brand.
4. **Composition**: framing, viewpoint, where the subject sits, and the empty space that text or UI will cover. Keep the focal point inside the area every crop keeps.
5. **Light and color**: time of day or light quality, contrast, and the palette tied to the brand tokens.
6. **Text in the image**: avoid it on responsive web pages so HTML text can be translated, read by screen readers and kept sharp. Exception: a self-contained repository `README.md` hero banner (where GitHub strips custom CSS/fonts) may include a crisp, high-contrast typographic or pixel-art tagline with matching `alt` text.
7. **Constraints**: brand rules, real product details that must be accurate, people and diversity, licensing and usage rights, file size limits.
8. **Avoid**: what would break it (clichés such as handshakes and glowing brains, clutter, wrong product details, extra fingers and garbled text from generators, trademarks of others).

## Repository Showcase Assets (Hero Banner & Gallery Grid)
- **Hero banner**: wide aspect ratio (`16:9` or `2.4:1`, e.g. `1280×540` or `1600×680`), clear silhouette readable on both GitHub dark and light backgrounds (`<picture>` with `prefers-color-scheme` when needed), and an atmospheric visual metaphor tied to the project's domain.
- **Showcase gallery grid**: pair 1 full-width primary capture of the real running application/engine with a 2-column row of secondary captures showing complementary views (e.g. gameplay/runtime view on the left, settings/inspector/comparison view on the right) at matching aspect ratios.

## Consistency across a set
- Fix the shared parameters once (style, palette, light direction, line weight, corner radius, camera angle) and repeat them verbatim in every brief of the set.
- Keep one reference image per set and compare each new asset with it side by side.
- Icons: one grid size, stroke width and corner style; check them together at the size they are used.

## Honesty
- Never invent customers, testimonials, results, awards or logos in an image. Product screenshots and mockups show the real product or are clearly marked as illustrative.
- Do not depict real, identifiable people without permission; generated people must not look like a real person.

## Deliver and check
- Export in modern formats (AVIF, WebP or optimized PNG with a fallback, SVG for icons and vector banners) at the sizes the layout needs, with responsive variants.
- Write alt text that states the image's purpose in the page; decorative images get an empty alt.
- Look at the image in the real layout at phone and desktop widths, in light and dark themes, with the real text over it, before calling it done.

## Before you finish
- [ ] Each asset has a stated job and placement.
- [ ] The brief covers use case, subject, style, composition, light, text, constraints and avoid.
- [ ] Set-wide parameters are fixed and repeated.
- [ ] Nothing fake or unlicensed; no text baked in without reason.
- [ ] Checked in the real layout, with alt text.
