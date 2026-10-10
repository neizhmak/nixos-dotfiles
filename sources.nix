# Change these URLs when updating platforms; no channel setup is required on a new host.
{
  nixpkgs = builtins.fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/6b316287bae2ee04c9b93c8c858d930fd07d7338.tar.gz";
    sha256 = "sha256-bXMRa9VTsHSPXL4Cw8R6JJLQeY3Y/IP4+YJCYVmQ7FY=";
  };
  # Same module code as the currently working WSL image; updates are optional.
  nixosWsl = builtins.fetchTarball {
    url = "https://github.com/nix-community/NixOS-WSL/archive/add6b01c7ca72240046b5d541a74845423f1ee35.tar.gz";
    sha256 = "sha256-pVadZqLm8RJcwLuDzJm7d2KO6e+RHPpIa/2qdqtn+B4=";
  };
  unstable = builtins.fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/b4fd65b198c599cbe814fcb9f42d25d021595ec9.tar.gz";
    sha256 = "sha256-ilerN1WLSvF+HMjziC/Wv99J5y02maDH+6hZPwsORKg=";
  };
}
