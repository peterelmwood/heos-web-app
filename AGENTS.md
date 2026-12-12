# Working in this repository

Read [`.specify/memory/constitution.md`](.specify/memory/constitution.md) before planning or changing
anything. It applies to all work here, whether or not it goes through Spec Kit.

For forms, that means:

- Build them with `showFormSheet` (`public/js/components/form-sheet.js`). Do not use `prompt()`, and
  do not add inputs to a plain `showSheet`, which closes before its action runs.
- Put the rules for a valid value in `public/js/checks.js`. The API uses the same file.

`README.md` covers the architecture, the REST API and how to run the tests.
