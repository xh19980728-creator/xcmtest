import { invalid, jsonFits, jsonObject, MIB } from './common.js';

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const schemaKeys = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'maxItems', 'maxLength',
  'minimum', 'maximum', 'enum',
]);
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);

function matchesSchemaDefinition(schema, depth = 0) {
  if (depth > 16 || !jsonObject(schema) || !types.has(schema.type) ||
      Object.keys(schema).some(key => !schemaKeys.has(key))) return false;
  const { additionalProperties, required, properties, items } = schema;
  if (['maxItems', 'maxLength'].some(key => schema[key] !== undefined &&
      (!Number.isSafeInteger(schema[key]) || schema[key] < 0))) return false;
  if (['minimum', 'maximum'].some(key => schema[key] !== undefined && !Number.isFinite(schema[key]))) return false;
  if (additionalProperties !== undefined && typeof additionalProperties !== 'boolean') return false;
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length > 200)) return false;
  if (required !== undefined && (!Array.isArray(required) ||
      required.some(key => typeof key !== 'string' || reservedKeys.has(key)))) return false;
  if (properties !== undefined && (!jsonObject(properties) || Object.keys(properties).length > 200 ||
      Object.entries(properties).some(([key, property]) => reservedKeys.has(key) ||
        !matchesSchemaDefinition(property, depth + 1)))) return false;
  return items === undefined || matchesSchemaDefinition(items, depth + 1);
}

function matchesState(schema, value) {
  if (schema.enum) {
    const encoded = JSON.stringify(value);
    if (!schema.enum.some(choice => JSON.stringify(choice) === encoded)) return false;
  }
  switch (schema.type) {
    case 'object':
      return jsonObject(value) && !schema.required?.some(key => !Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, child]) => {
          if (reservedKeys.has(key)) return false;
          if (schema.properties && Object.hasOwn(schema.properties, key)) {
            return matchesState(schema.properties[key], child);
          }
          return schema.additionalProperties !== false;
        });
    case 'array':
      return Array.isArray(value) && value.length <= (schema.maxItems ?? 10_000) &&
        (!schema.items || value.every(child => matchesState(schema.items, child)));
    case 'string':
      return typeof value === 'string' && value.length <= (schema.maxLength ?? MIB);
    case 'integer':
    case 'number':
      return Number.isFinite(value) && (schema.type !== 'integer' || Number.isSafeInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum);
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

export function validateComponentState(pkg) {
  if (!matchesSchemaDefinition(pkg.stateSchema)) {
    invalid('The component state schema is invalid or uses unsupported fields.', 'stateSchema');
  }
  if (!Object.hasOwn(pkg, 'initialState') || !jsonFits(pkg.initialState, MIB) ||
      !matchesState(pkg.stateSchema, pkg.initialState)) {
    invalid('Initial state must match its schema and stay within 1 MiB.', 'initialState');
  }
}

function isBoundedPortSchema(schema) {
  const pending = [[schema, 0]];
  let nodes = 0;
  while (pending.length > 0) {
    const [value, depth] = pending.pop();
    if (++nodes > 10_000 || depth > 24 || (typeof value === 'number' && !Number.isFinite(value))) return false;
    if (value === null || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (reservedKeys.has(key)) return false;
      pending.push([child, depth + 1]);
    }
  }
  return matchesSchemaDefinition(schema);
}

export function validateLinkPorts(linkPorts) {
  if (linkPorts === undefined) return;
  if (!jsonObject(linkPorts) || Object.keys(linkPorts).some(key => key !== 'inputs' && key !== 'outputs') ||
      !jsonFits(linkPorts, 32 * 1024)) {
    invalid('Link ports must be valid input/output declarations within 32 KiB.', 'linkPorts');
  }
  for (const [direction, ports] of Object.entries(linkPorts)) {
    if (!Array.isArray(ports) || ports.length > 8) {
      invalid('A component may declare up to eight ports in each direction.', 'linkPorts.' + direction);
    }
    const seen = new Set();
    for (const port of ports) {
      if (!jsonObject(port) || !Object.hasOwn(port, 'schema') || Object.keys(port).length !== 3 ||
          typeof port.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/u.test(port.id) || seen.has(port.id) ||
          typeof port.label !== 'string' || !port.label.trim() || port.label.length > 80 ||
          /[\x00-\x1f\x7f]/u.test(port.label) || !isBoundedPortSchema(port.schema)) {
        invalid('A link port has an invalid ID, label, or schema.', 'linkPorts.' + direction);
      }
      seen.add(port.id);
    }
  }
}
