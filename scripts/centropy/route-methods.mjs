// The capability catalogue owns these product methods. Next's implicit HEAD
// and OPTIONS handling is not an additional capability.
const capabilityMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])

export function routeMethods(ts, file, code) {
  const parsed = ts.createSourceFile(file, code, ts.ScriptTarget.Latest)
  const methods = new Set()
  const add = name => {
    if (capabilityMethods.has(name)) methods.add(name)
  }
  const addBinding = name => {
    if (ts.isIdentifier(name)) add(name.text)
    else for (const element of name.elements) {
      if (ts.isBindingElement(element)) addBinding(element.name)
    }
  }
  for (const statement of parsed.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue
      if (!statement.exportClause) throw new Error(`${file}: explicitly name route exports so the capability inventory can verify them`)
      if (ts.isNamedExports(statement.exportClause)) {
        for (const exported of statement.exportClause.elements) {
          if (!exported.isTypeOnly) add(exported.name.text)
        }
      }
      continue
    }

    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined
    if (!modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
      || modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword || modifier.kind === ts.SyntaxKind.DeclareKeyword)) continue
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) add(statement.name.text)
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) addBinding(declaration.name)
    }
  }
  return methods
}
