"""API REST avec Flask. Les notes sont gardées en mémoire (redémarrage = liste vide).

Dépendances dans requirements.txt : StackDroid crée l'environnement (.venv) et lance pip tout seul.
"""
import os

from flask import Flask, jsonify, request

app = Flask(__name__)
notes = [{"id": 1, "texte": "Bienvenue sur StackDroid"}]


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/api/notes")
def lister():
    return jsonify(notes)


@app.post("/api/notes")
def ajouter():
    texte = (request.get_json(silent=True) or {}).get("texte", "").strip()
    if not texte:
        return {"erreur": "texte manquant"}, 400
    note = {"id": max((n["id"] for n in notes), default=0) + 1, "texte": texte}
    notes.append(note)
    return note, 201


@app.delete("/api/notes/<int:note_id>")
def supprimer(note_id):
    notes[:] = [n for n in notes if n["id"] != note_id]
    return "", 204


@app.get("/")
def accueil():
    return '<!doctype html><meta charset="utf-8"><title>API Flask</title><h1>API Flask</h1><p>Voir <a href="/api/notes">/api/notes</a></p>'


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5000")))
