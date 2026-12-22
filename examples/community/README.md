# Community gate and workflow recipes

Real-world gate and workflow configurations shared by Software Factory
adopters: monorepo gates, Rust/Python/Go verifier recipes, local-model
workflows, and other tested setups.

Looking for inspiration, or want to share your own setup first? Start a
thread in [GitHub Discussions](https://github.com/agentrail-co/software-factory/discussions)
under **Show and tell**. For setup help, use the **Q&A** category.

## Contribute a recipe

1. Add a directory named after your recipe, for example
   `examples/community/<your-recipe>/`, containing the `.factory/`
   configuration files (gates, workflows, policies) and a `README.md`
   that explains:
   - the repository shape and agent harness the recipe targets;
   - what each gate or workflow checks, and why;
   - any prerequisites (tools, Docker images, model endpoints);
   - known limitations.
2. Remove every token, secret, and private URL. Use obviously fake values
   such as `test-token-...` where an example value is needed.
3. Validate the configuration before opening a pull request:

   ```sh
   factory validate examples/community/<your-recipe>
   ```

   The recipe must validate with no errors. If it references files
   outside its own directory, say so in its `README.md`.
4. Open a pull request against `main`, following
   [CONTRIBUTING.md](../../CONTRIBUTING.md). Sign off your commits with
   `git commit -s`.

Recipes here are community-contributed examples, not part of the
validated `factory/v1beta1` schema examples in the parent
[`examples/`](../README.md) directory. Review a recipe before adopting
it in your own repository, especially any gate command it runs.
