"""Vérification d'un fichier Python pour l'éditeur de StackDroid.

Lit le code sur l'entrée standard (nom du fichier en argument) et écrit sur la sortie une liste JSON
d'erreurs : [{line, col, endLine, endCol, message, severity, source}].
  1. erreurs de syntaxe : compile() (position exacte, comme à l'exécution) ;
  2. analyse pyflakes (livré dans src/linters/pyflakes) : noms non définis, imports inutiles,
     variables jamais utilisées, f-strings sans {…}, return hors fonction…
Messages traduits en français pour les cas courants, sinon laissés en anglais.
"""
import ast
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

SYNTAX_FR = [
    (r"^invalid syntax$", "syntaxe invalide"),
    (r"^invalid syntax\. Perhaps you forgot a comma\?$", "syntaxe invalide : une virgule oubliée ?"),
    (r"^expected ':'$", "« : » attendu"),
    (r"^expected an indented block(.*)$", r"bloc indenté attendu\1"),
    (r"^unexpected indent$", "indentation inattendue"),
    (r"^unindent does not match any outer indentation level$", "la désindentation ne correspond à aucun niveau d'indentation"),
    (r"^inconsistent use of tabs and spaces in indentation$", "mélange de tabulations et d'espaces dans l'indentation"),
    (r"^unterminated string literal(.*)$", r"chaîne de caractères non terminée\1"),
    (r"^unterminated triple-quoted string literal(.*)$", r"chaîne triple-guillemets non terminée\1"),
    (r"^'(.)' was never closed$", r"« \1 » n'est jamais refermé"),
    (r"^unmatched '(.)'$", r"« \1 » fermant sans ouvrant"),
    (r"^closing parenthesis '(.)' does not match opening parenthesis '(.)'(.*)$", r"« \1 » ne correspond pas à « \2 »\3"),
    (r"^cannot assign to (.*)$", r"impossible d'affecter à \1"),
    (r"^Missing parentheses in call to 'print'\. Did you mean print\(\.\.\.\)\?$", "parenthèses manquantes : print(...) en Python 3"),
    (r"^'return' outside function$", "« return » en dehors d'une fonction"),
    (r"^'await' outside (async )?function$", "« await » en dehors d'une fonction async"),
    (r"^unexpected EOF while parsing$", "fin de fichier inattendue"),
    (r"^invalid character '(.*)' \((U\+[0-9A-F]+)\)$", r"caractère invalide « \1 » (\2)"),
    (r"^Did you mean '(.*)'\?$", r"Vouliez-vous dire « \1 » ?"),
]


def fr_syntax(msg):
    for pat, rep in SYNTAX_FR:
        if re.match(pat, msg):
            return re.sub(pat, rep, msg)
    return msg


# messages pyflakes : classe → (gravité, gabarit français utilisant message_args)
PYFLAKES_FR = {
    "UndefinedName": ("error", "nom non défini : {0}"),
    "UndefinedLocal": ("error", "variable locale {0} utilisée avant d'être affectée (définie ligne {1})"),
    "UndefinedExport": ("error", "nom exporté dans __all__ mais non défini : {0}"),
    "DuplicateArgument": ("error", "argument en double : {0}"),
    "ReturnOutsideFunction": ("error", "« return » en dehors d'une fonction"),
    "YieldOutsideFunction": ("error", "« yield » en dehors d'une fonction"),
    "ContinueOutsideLoop": ("error", "« continue » en dehors d'une boucle"),
    "BreakOutsideLoop": ("error", "« break » en dehors d'une boucle"),
    "DefaultExceptNotLast": ("error", "« except: » sans type doit être le dernier"),
    "TwoStarredExpressions": ("error", "deux expressions étoilées dans une affectation"),
    "UnusedImport": ("warning", "{0} importé mais jamais utilisé"),
    "UnusedVariable": ("warning", "variable locale {0} affectée mais jamais utilisée"),
    "RedefinedWhileUnused": ("warning", "{0} redéfini (ligne {1}) sans avoir été utilisé"),
    "ImportShadowedByLoopVar": ("warning", "l'import {0} (ligne {1}) est masqué par la variable de boucle"),
    "ImportStarUsed": ("warning", "« from {0} import * » : impossible de vérifier les noms"),
    "ImportStarUsage": ("info", "{0} vient peut-être de « from {1} import * »"),
    "FStringMissingPlaceholders": ("warning", "f-string sans aucun {{…}}"),
    "IsLiteral": ("warning", "« is » avec une valeur littérale : utilisez « == »"),
    "IfTuple": ("warning", "condition toujours vraie : c'est un tuple non vide"),
    "AssertTuple": ("warning", "assert toujours vrai : c'est un tuple non vide"),
    "RaiseNotImplemented": ("warning", "« raise NotImplemented » : vouliez-vous dire NotImplementedError ?"),
    "MultiValueRepeatedKeyLiteral": ("warning", "clé {0} répétée avec des valeurs différentes dans le dictionnaire"),
    "MultiValueRepeatedKeyVariable": ("warning", "clé {0} répétée avec des valeurs différentes dans le dictionnaire"),
}


def main():
    filename = sys.argv[1] if len(sys.argv) > 1 else "<fichier>"
    source = sys.stdin.buffer.read().decode("utf-8", "replace")
    out = []
    try:
        tree = compile(source, filename, "exec", ast.PyCF_ONLY_AST | ast.PyCF_TYPE_COMMENTS)
    except SyntaxError as e:
        d = {"line": e.lineno or 1, "col": e.offset or 1, "message": fr_syntax(e.msg or "syntaxe invalide"),
             "severity": "error", "source": "Python"}
        if getattr(e, "end_lineno", None) and getattr(e, "end_offset", None) and (e.end_lineno, e.end_offset) > (d["line"], d["col"]):
            d["endLine"], d["endCol"] = e.end_lineno, e.end_offset
        out.append(d)
        print(json.dumps(out))
        return
    except (ValueError, TypeError) as e:  # octet nul…
        print(json.dumps([{"line": 1, "col": 1, "message": str(e), "severity": "error", "source": "Python"}]))
        return
    try:
        from pyflakes import checker
        w = checker.Checker(tree, filename=filename)
        for m in sorted(w.messages, key=lambda m: (m.lineno, m.col)):
            name = type(m).__name__
            sev, tpl = PYFLAKES_FR.get(name, ("warning", None))
            try:
                msg = tpl.format(*m.message_args) if tpl else m.message % m.message_args
            except Exception:
                msg = m.message % m.message_args
            out.append({"line": m.lineno, "col": (m.col or 0) + 1, "message": msg.replace("'", "") if tpl else msg,
                        "severity": sev, "source": "pyflakes"})
    except Exception as e:  # pyflakes trop ancien / version de Python non gérée : la syntaxe suffit
        sys.stderr.write("pyflakes : %s\n" % e)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
