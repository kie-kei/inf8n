import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { history, historyKeymap, indentWithTab, standardKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";

export function editor(parent: HTMLElement, doc: string, writable: boolean, save: () => void, changed: () => void) {
  const wrapping = new Compartment();
  const access = new Compartment();
  const mode = (edit: boolean) => [EditorState.readOnly.of(!edit), EditorView.editable.of(edit)];
  const view = new EditorView({
    parent, doc,
    extensions: [
      EditorView.contentAttributes.of({"aria-label":"Текст документа",spellcheck:"false",tabindex:"0"}),
      access.of(mode(writable)), lineNumbers(), highlightActiveLine(), wrapping.of([]),
      history(), search({top:true}),
      keymap.of([
        {key:"Mod-s",run:v=>{ if (!v.state.readOnly) save(); return true; }},
        ...standardKeymap,
        indentWithTab, ...historyKeymap, ...searchKeymap,
      ]),
      EditorView.updateListener.of(update => { if (update.docChanged) changed(); }),
    ],
  });
  let saved = view.state.doc;
  return {
    get dirty() { return !saved.eq(view.state.doc); },
    wrap: (on:boolean) => view.dispatch({effects:wrapping.reconfigure(on ? EditorView.lineWrapping : [])}),
    lock: () => view.dispatch({effects:access.reconfigure(mode(false))}),
    snapshot: () => view.state.doc,
    confirm(text: typeof saved) { saved = text; changed(); },
    destroy: () => view.destroy(),
  };
}
