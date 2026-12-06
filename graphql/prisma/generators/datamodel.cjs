#!/usr/bin/env node
// Prisma generator: writes the full datamodel (fields, ids, nullability, defaults,
// relation keys) to JSON. The GraphQL schema is built from it at runtime, because the
// runtime datamodel inside the generated client leaves most of that out.
const { generatorHandler } = require('@prisma/generator-helper');
const fs = require('node:fs');
const path = require('node:path');

generatorHandler({
  onManifest: () => ({ prettyName: 'GraphQL datamodel JSON', defaultOutput: '../src/generated/datamodel.json' }),
  onGenerate: async (options) => {
    const out = options.generator.output?.value;
    if (!out) throw new Error('datamodel generator: no output path');
    const models = options.dmmf.datamodel.models.map((m) => ({
      name: m.name,
      dbName: m.dbName,
      primaryKey: m.primaryKey ? m.primaryKey.fields : null,
      uniqueFields: m.uniqueFields,
      fields: m.fields.map((f) => ({
        name: f.name,
        kind: f.kind,
        type: f.type,
        isList: f.isList,
        isRequired: f.isRequired,
        isId: f.isId,
        isUnique: f.isUnique,
        hasDefaultValue: f.hasDefaultValue,
        isUpdatedAt: f.isUpdatedAt,
        isReadOnly: f.isReadOnly,
        relationName: f.relationName ?? null,
        relationFromFields: f.relationFromFields ?? [],
        relationToFields: f.relationToFields ?? [],
        nativeType: f.nativeType ?? null,
      })),
    }));
    const enums = options.dmmf.datamodel.enums.map((e) => ({ name: e.name, values: e.values.map((v) => v.name) }));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ models, enums }, null, 1));
  },
});
