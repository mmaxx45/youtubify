// The package ships no types: its default export is true while Squirrel runs an install/update hook
declare module "electron-squirrel-startup" {
  const started: boolean;
  export default started;
}
