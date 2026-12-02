import { HttpError } from '../http.js';

const UNIT_TO_MM = new Map([
  ['mm', 1], ['millimeter', 1], ['millimeters', 1], ['millimetre', 1], ['millimetres', 1], ['مم', 1],
  ['cm', 10], ['centimeter', 10], ['centimeters', 10], ['centimetre', 10], ['centimetres', 10], ['سم', 10],
  ['m', 1000], ['meter', 1000], ['meters', 1000], ['metre', 1000], ['metres', 1000], ['م', 1000], ['متر', 1000],
  ['micron', 0.001], ['microns', 0.001], ['um', 0.001], ['µm', 0.001], ['μm', 0.001],
]);

function normalizedUnit(value, label = 'unit') {
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be mm, cm, or m.`);
  const unit = value.trim().toLowerCase();
  const factor = UNIT_TO_MM.get(unit);
  if (!factor) throw new HttpError(400, `${label} must be mm, cm, or m.`);
  return { unit, factor };
}

function dimensionNumber(value, label) {
  const validString = typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim());
  if (!(typeof value === 'number' && Number.isFinite(value)) && !validString) {
    throw new HttpError(400, `${label} must be a finite non-negative number.`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new HttpError(400, `${label} must be a finite non-negative number.`);
  return number;
}

function canonicalDimension(value, factor, label, multiplier = 1, { allowZero = false } = {}) {
  const number = dimensionNumber(value, label);
  const canonical = number * factor * multiplier;
  if (!Number.isSafeInteger(canonical) || (!allowZero && canonical <= 0)) {
    throw new HttpError(400, `${label} is outside the supported precision or range.`);
  }
  return canonical;
}

function parseDimensionText(value) {
  const text = value.trim().replace(/\s*\([^()]*\)\s*$/, '');
  const parts = text.split(/[xX×*/]/);
  if (parts.length < 2 || parts.length > 3) return null;
  const parsed = parts.map((part) => part.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([\p{L}]+)?$/u));
  if (parsed.some((part) => !part)) {
    if (parts.some((part) => /^[+-]?(?:\d|\.\d)/.test(part.trim()))) {
      throw new HttpError(400, 'dimensions must use finite numbers and compatible mm, cm, or m units.');
    }
    return null;
  }
  const units = parsed.map((part) => part[2]).filter(Boolean);
  if (new Set(units.map((unit) => unit.toLowerCase())).size > 1) {
    throw new HttpError(400, 'dimensions must use one compatible unit.');
  }
  // Unitless legacy text remains text; never guess its scale for matching.
  if (!units.length) return null;
  const { factor } = normalizedUnit(units[0], 'dimensions unit');
  const result = {
    widthMm: canonicalDimension(parsed[0][1], factor, 'width'),
    heightMm: canonicalDimension(parsed[1][1], factor, 'height'),
  };
  if (parsed[2]) {
    result.thicknessMicrons = canonicalDimension(parsed[2][1], factor, 'thickness', 1000, { allowZero: true });
    result.thicknessMm = Math.round(result.thicknessMicrons / 1000);
  }
  return result;
}

/** Normalize explicit dimensions to integer mm and integer micrometres. */
export function normalizeMaterialDimensions(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') return parseDimensionText(input);
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'dimensions must be a structured object or an unambiguous dimension string.');
  }

  const has = (key) => Object.hasOwn(input, key) && input[key] !== undefined;
  const aliases = {
    width: [['widthMm', 'width_mm', 'mm'], ['widthCm', 'width_cm', 'cm'], ['widthM', 'width_m', 'm'], ['width', null, null]],
    height: [['heightMm', 'height_mm', 'mm'], ['heightCm', 'height_cm', 'cm'], ['heightM', 'height_m', 'm'], ['height', null, null]],
    thickness: [
      ['thicknessMm', 'thickness_mm', 'mm'], ['thicknessCm', 'thickness_cm', 'cm'],
      ['thicknessM', 'thickness_m', 'm'], ['thicknessMicrons', 'thickness_microns', 'micron'],
      ['thickness', null, null],
    ],
  };
  const selected = {};
  for (const [dimension, variants] of Object.entries(aliases)) {
    const matches = variants.flatMap(([camel, snake, unit]) => [camel, snake].filter(Boolean)
      .filter(has).map((key) => ({ key, unit })));
    if (matches.length > 1) throw new HttpError(400, `${dimension} may only be supplied in one unit.`);
    selected[dimension] = matches[0] ?? null;
  }
  const hasAny = Object.values(selected).some(Boolean);
  if (!hasAny) return null;
  if (Boolean(selected.width) !== Boolean(selected.height)) throw new HttpError(400, 'width and height must be supplied together.');

  let sharedUnit = null;
  const genericDimensions = [selected.width, selected.height, selected.thickness]
    .filter((dimension) => dimension?.unit === null);
  if (genericDimensions.length) {
    if (input.unit !== undefined || input.dimensionUnit !== undefined) {
      const rawUnit = input.dimensionUnit ?? input.unit;
      const parsedUnit = normalizedUnit(rawUnit, 'dimensions unit');
      sharedUnit = { unit: parsedUnit.unit, factor: parsedUnit.factor };
    } else {
      throw new HttpError(400, 'generic dimensions require a supported unit.');
    }
  }
  const resolveFactor = (selectedDimension, label) => {
    if (!selectedDimension) return null;
    if (selectedDimension.unit) return normalizedUnit(selectedDimension.unit, `${label} unit`).factor;
    if (sharedUnit) return sharedUnit.factor;
    // Alias fields already include their unit and do not require a shared unit.
    return null;
  };
  const widthFactor = resolveFactor(selected.width, 'width');
  const heightFactor = resolveFactor(selected.height, 'height');
  const thicknessFactor = resolveFactor(selected.thickness, 'thickness');
  if (widthFactor !== heightFactor) throw new HttpError(400, 'width and height must use compatible units.');
  if (sharedUnit && [selected.width, selected.height, selected.thickness].filter(Boolean)
    .some((dimension) => dimension.unit && normalizedUnit(dimension.unit).factor !== sharedUnit.factor)) {
    throw new HttpError(400, 'dimensions must use compatible units.');
  }

  const result = {};
  if (selected.width) {
    result.widthMm = canonicalDimension(input[selected.width.key], widthFactor, 'width');
    result.heightMm = canonicalDimension(input[selected.height.key], heightFactor, 'height');
  }
  if (!selected.thickness) return result;
  result.thicknessMicrons = canonicalDimension(input[selected.thickness.key], thicknessFactor ?? widthFactor ?? 1,
    'thickness', 1000, { allowZero: true });
  result.thicknessMm = Math.round(result.thicknessMicrons / 1000);
  return result;
}
