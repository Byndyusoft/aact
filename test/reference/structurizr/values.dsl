workspace {
  model {
    p = person "P" "Buys" enterprise
    s = softwareSystem views themes {
      description !docs
      tags enterprise core !script instanceOf
      c = container "Settings" "Loads" configuration "core" {
        url https://example.com
      }
      d = container configuration "Holds settings" {
        technology deploymentNode
        k = component styles branding terminology theme {
          description healthCheck
          tags archetypes !include -> =
        }
      }
    }
    t = softwareSystem "T" = {
      description ->z
      tags =
      properties {
        k =
        l ->z
        -> m
        !docs n
      }
      perspectives {
        Cost -> =
      }
    }
    path = softwareSystem "Path" C:\new\data
    p -> s views = ->
    p -> t =
  }
}
