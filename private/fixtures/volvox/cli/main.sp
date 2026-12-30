import cli;
import volvox;

fn main(args: List[Str]) ~> cli.Exit {
    match cli.number(false, volvox.kv_elements(128, 4, 64)) {
        Bool.True {} when (cli.WriteResult.Written {} = cli.print("\n")) => cli.Exit.Success {},
        _ => cli.Exit.Failure {},
    }
}
