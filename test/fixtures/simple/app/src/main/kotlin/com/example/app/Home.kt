package com.example.app

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.example.lib.Greeting

@Composable
fun Home() {
    Greeting("app")
}

@Preview(name = "Home", widthDp = 360)
@Composable
private fun HomePreview() {
    MaterialTheme { Surface { Home() } }
}
