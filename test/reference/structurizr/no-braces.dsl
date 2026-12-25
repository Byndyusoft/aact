workspace "Name" "Description"

  model
    user = person "User"
    shop = softwareSystem "Shop"
    user -> shop "Uses"
  }

}
